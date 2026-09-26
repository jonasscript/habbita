import hashlib
import io
import logging
import re
import shutil
import threading
import time
from collections import OrderedDict
from typing import Optional, Tuple

from PIL import Image, ImageEnhance, ImageOps

from src.config.settings import settings
from src.models.schemas import ExtractedPaymentData, PaymentType
from src.services.template_registry import BankTemplate, template_registry


LOGGER = logging.getLogger(__name__)
OCR_CACHE_KEY_VERSION = "receipt-v4-low-contrast-regions"


class OCRService:
    """
    Singleton wrapper around Tesseract that processes payment-receipt images
    and extracts structured payment information.
    """

    _instance: Optional["OCRService"] = None

    def __init__(self) -> None:
        # Process-local, bounded cache. Values contain OCR text and structured
        # fields only; uploaded image bytes are never retained.
        self._result_cache: OrderedDict[
            str,
            tuple[float, ExtractedPaymentData, bool],
        ] = OrderedDict()
        self._result_cache_lock = threading.RLock()

    # ------------------------------------------------------------------
    # Singleton access
    # ------------------------------------------------------------------

    @classmethod
    def get_instance(cls) -> "OCRService":
        if cls._instance is None:
            cls._instance = cls()
        return cls._instance

    # ------------------------------------------------------------------
    # Tesseract readiness
    # ------------------------------------------------------------------

    def _configure_tesseract(self):
        import pytesseract

        if settings.OCR_TESSERACT_CMD:
            pytesseract.pytesseract.tesseract_cmd = settings.OCR_TESSERACT_CMD
        return pytesseract

    def is_ready(self) -> bool:
        try:
            pytesseract = self._configure_tesseract()
            cmd = settings.OCR_TESSERACT_CMD or "tesseract"
            if not settings.OCR_TESSERACT_CMD and shutil.which(cmd) is None:
                return False
            pytesseract.get_tesseract_version()
            available_langs = set(pytesseract.get_languages(config=""))
            required_langs = set(settings.ocr_tesseract_language_list)
            return required_langs.issubset(available_langs)
        except Exception:
            return False

    def is_loaded(self) -> bool:
        return self.is_ready()

    # ------------------------------------------------------------------
    # Core processing
    # ------------------------------------------------------------------

    def scan_payment_receipt(
        self,
        image_bytes: bytes,
        *,
        template_id: Optional[str] = None,
        cache_source_bytes: Optional[bytes] = None,
        bypass_cache: bool = False,
    ) -> tuple[ExtractedPaymentData, bool, bool]:
        """
        Extract one receipt using the result cache and, when explicitly
        requested, the template's fast OCR settings.

        Returns ``(data, cache_hit, fast_path)``. The generic OCR flow remains
        the automatic fallback whenever a fast result is incomplete.
        """
        template: Optional[BankTemplate] = None
        if template_id:
            template = template_registry.get_template(template_id)
            if template is None:
                raise ValueError(f"Unknown OCR template: {template_id}")

        cache_key = self._result_cache_key(
            cache_source_bytes if cache_source_bytes is not None else image_bytes,
            template_id,
        )
        if bypass_cache:
            self._remove_cached_result(cache_key)
        else:
            cached = self._get_cached_result(cache_key)
            if cached is not None:
                cached_result, cached_fast_path = cached
                LOGGER.info("OCR cache hit template=%s", template_id or "auto")
                return cached_result, True, cached_fast_path

        started = time.perf_counter()
        fast_path = False
        fell_back = False

        if template is not None and template.supports_fast_ocr:
            fast_path = True
            raw_text, confidence, sorted_blocks, img_dims = self._process_template_image(
                image_bytes,
                template,
            )
            extracted = self.extract_payment_data(
                raw_text,
                confidence,
                sorted_blocks,
                img_dims,
                template=template,
            )
            if not self._is_valid_fast_result(extracted, template):
                fell_back = True
                raw_text, confidence, sorted_blocks, img_dims = self.process_image(image_bytes)
                # Do not force a caller-provided template that does not match
                # the complete OCR text. This protects extraction when a hint
                # is stale or was selected incorrectly.
                fallback_template = (
                    template if template.match_score(raw_text) > 0 else None
                )
                extracted = self.extract_payment_data(
                    raw_text,
                    confidence,
                    sorted_blocks,
                    img_dims,
                    template=fallback_template,
                )
        else:
            raw_text, confidence, sorted_blocks, img_dims = self.process_image(image_bytes)
            extraction_template = template
            if template is not None and template.match_score(raw_text) <= 0:
                extraction_template = None
            extracted = self.extract_payment_data(
                raw_text,
                confidence,
                sorted_blocks,
                img_dims,
                template=extraction_template,
            )

        accepted_fast_path = fast_path and not fell_back
        if self._is_cacheable_result(extracted):
            self._store_cached_result(cache_key, extracted, accepted_fast_path)
        else:
            LOGGER.info(
                "OCR result not cached because required fields are incomplete template=%s",
                extracted.matched_template or "none",
            )
        LOGGER.info(
            "OCR completed template=%s matched=%s fast=%s fallback=%s duration_ms=%d",
            template_id or "auto",
            extracted.matched_template or "none",
            fast_path,
            fell_back,
            round((time.perf_counter() - started) * 1000),
        )
        return self._copy_result(extracted), False, accepted_fast_path

    def get_cached_payment_receipt(
        self,
        source_bytes: bytes,
        *,
        template_id: Optional[str] = None,
    ) -> Optional[tuple[ExtractedPaymentData, bool, bool]]:
        """Look up a raw upload before PDF rendering/image preprocessing."""
        cache_key = self._result_cache_key(source_bytes, template_id)
        cached = self._get_cached_result(cache_key)
        if cached is None:
            return None
        result, fast_path = cached
        LOGGER.info("OCR pre-process cache hit template=%s", template_id or "auto")
        return result, True, fast_path

    def _process_template_image(
        self,
        image_bytes: bytes,
        template: BankTemplate,
    ) -> Tuple[str, float, list, tuple]:
        """Run one OCR pass using layout hints from a known template."""
        image = Image.open(io.BytesIO(image_bytes)).convert("RGB")
        if template.ocr_region:
            image = self._crop_normalised_region(image, template.ocr_region)
        if template.ocr_max_dimension and max(image.size) > template.ocr_max_dimension:
            ratio = template.ocr_max_dimension / max(image.size)
            image = image.resize(
                (
                    max(1, round(image.width * ratio)),
                    max(1, round(image.height * ratio)),
                ),
                Image.LANCZOS,
            )

        config = settings.OCR_TESSERACT_CONFIG
        if template.ocr_psm is not None:
            config = re.sub(r"(?:^|\s)--psm\s+\d+", "", config).strip()
            config = f"{config} --psm {template.ocr_psm}".strip()

        full_text, confidence, blocks, dimensions, _word_count = self._run_tesseract(
            image,
            block_level="line",
            language=template.ocr_language or settings.OCR_TESSERACT_LANG,
            config=config,
        )
        return full_text, round(confidence, 4), blocks, dimensions

    @staticmethod
    def _crop_normalised_region(
        image: Image.Image,
        region: tuple[float, float, float, float],
    ) -> Image.Image:
        left, top, right, bottom = region
        width, height = image.size
        return image.crop((
            round(width * left),
            round(height * top),
            round(width * right),
            round(height * bottom),
        ))

    @staticmethod
    def _is_valid_fast_result(
        extracted: ExtractedPaymentData,
        template: BankTemplate,
    ) -> bool:
        if template.match_score(extracted.raw_text) <= 0:
            return False
        if extracted.confidence_score < template.ocr_min_confidence:
            return False
        return all(
            bool(getattr(extracted, field, None))
            for field in template.ocr_required_fields
        )

    def _result_cache_key(self, image_bytes: bytes, template_id: Optional[str]) -> str:
        digest = hashlib.sha256()
        digest.update(OCR_CACHE_KEY_VERSION.encode("utf-8"))
        digest.update(b"\0")
        digest.update(image_bytes)
        digest.update(b"\0")
        digest.update((template_id or "auto").encode("utf-8"))
        digest.update(b"\0")
        digest.update(template_registry.cache_version.encode("utf-8"))
        digest.update(b"\0")
        digest.update(settings.OCR_TESSERACT_LANG.encode("utf-8"))
        digest.update(b"\0")
        digest.update(settings.OCR_TESSERACT_CONFIG.encode("utf-8"))
        return digest.hexdigest()

    @staticmethod
    def _is_cacheable_result(extracted: ExtractedPaymentData) -> bool:
        if not extracted.matched_template or not extracted.amount:
            return False
        template = template_registry.get_template(extracted.matched_template)
        if template is None:
            return False
        return all(
            bool(getattr(extracted, field, None))
            for field in template.ocr_required_fields
        )

    def _get_cached_result(
        self,
        cache_key: str,
    ) -> Optional[tuple[ExtractedPaymentData, bool]]:
        max_entries = max(0, settings.OCR_CACHE_MAX_ENTRIES)
        ttl_seconds = max(0, settings.OCR_CACHE_TTL_SECONDS)
        if max_entries == 0 or ttl_seconds == 0:
            return None

        now = time.monotonic()
        with self._result_cache_lock:
            cached = self._result_cache.get(cache_key)
            if cached is None:
                return None
            expires_at, result, fast_path = cached
            if expires_at <= now:
                self._result_cache.pop(cache_key, None)
                return None
            self._result_cache.move_to_end(cache_key)
            return self._copy_result(result), fast_path

    def _store_cached_result(
        self,
        cache_key: str,
        result: ExtractedPaymentData,
        fast_path: bool,
    ) -> None:
        max_entries = max(0, settings.OCR_CACHE_MAX_ENTRIES)
        ttl_seconds = max(0, settings.OCR_CACHE_TTL_SECONDS)
        if max_entries == 0 or ttl_seconds == 0:
            return

        with self._result_cache_lock:
            self._result_cache[cache_key] = (
                time.monotonic() + ttl_seconds,
                self._copy_result(result),
                fast_path,
            )
            self._result_cache.move_to_end(cache_key)
            while len(self._result_cache) > max_entries:
                self._result_cache.popitem(last=False)

    def _remove_cached_result(self, cache_key: str) -> None:
        with self._result_cache_lock:
            self._result_cache.pop(cache_key, None)

    def clear_result_cache(self) -> None:
        with self._result_cache_lock:
            self._result_cache.clear()

    @staticmethod
    def _copy_result(result: ExtractedPaymentData) -> ExtractedPaymentData:
        return result.model_copy(deep=True)

    def process_image(
        self,
        image_bytes: bytes,
        *,
        allow_rotation: bool = True,
        block_level: str = "line",
    ) -> Tuple[str, float, list, tuple]:
        """
        Run Tesseract OCR on the given image bytes.

        Returns
        -------
        (full_text, avg_confidence, sorted_blocks, img_dims)
        """
        image = Image.open(io.BytesIO(image_bytes)).convert("RGB")
        full_text, avg_confidence, sorted_blocks, img_dims, word_count = self._run_tesseract(
            image,
            block_level=block_level,
        )

        # JEP's light grey amount rows can make OCR read "$0.41" as "50.41".
        # Keep the targeted second pass from the previous OCR implementation for
        # this known app layout.
        if "JEP" in full_text.upper() and "COMPROBANTE DE TRANSFERENCIA" in full_text.upper():
            enhanced = ImageEnhance.Contrast(image).enhance(2.0)
            enhanced_result = self._run_tesseract(enhanced, block_level=block_level)
            current_result = (full_text, avg_confidence, sorted_blocks, img_dims, word_count)
            if self._ocr_score(enhanced_result) > self._ocr_score(current_result):
                full_text, avg_confidence, sorted_blocks, img_dims, word_count = enhanced_result

        retried_fields: set[str] = set()
        detected_template = template_registry.find_best_template(full_text)
        if block_level == "line" and detected_template and detected_template.ocr_field_regions:
            (
                full_text,
                avg_confidence,
                sorted_blocks,
                word_count,
                retried_fields,
            ) = self._apply_template_field_regions(
                image,
                detected_template,
                full_text,
                avg_confidence,
                sorted_blocks,
                word_count,
            )

        # This format places the low-contrast date in a known card. Try that
        # small region before the generic full-image contrast retry.
        if (
            block_level == "line"
            and "date" not in retried_fields
            and detected_template is not None
            and detected_template.id in {
                "banco_guayaquil_transferencia_tarjeta",
                "banco_guayaquil_transferencia_instituciones",
            }
            and self._is_guayaquil_transfer_card(full_text)
        ):
            card = self._crop_guayaquil_transfer_card(image)
            retry_text, retry_confidence, retry_blocks, _retry_dims, retry_word_count = self._run_tesseract(
                card,
                block_level=block_level,
            )
            if self._contains_date_candidate(retry_text):
                # The low-contrast date is commonly misread in the full image
                # even when it looks syntactically valid. Put the focused card
                # pass first so field extraction uses its value.
                full_text = self._merge_ocr_lines(retry_text, full_text)
                sorted_blocks = self._merge_blocks(sorted_blocks, retry_blocks)
                word_count = max(word_count, retry_word_count)
                avg_confidence = max(avg_confidence, retry_confidence)

        # Mobile receipts often render secondary labels like Fecha in light
        # grey. A contrast pass recovers those labels without replacing the
        # primary OCR result used by amount/account templates.
        if block_level == "line" and self._may_need_date_retry(full_text):
            enhanced = ImageEnhance.Contrast(image.convert("L")).enhance(2.0)
            retry_text, retry_confidence, retry_blocks, _retry_dims, retry_word_count = self._run_tesseract(
                enhanced,
                block_level=block_level,
            )
            if self._contains_date_candidate(retry_text):
                full_text = self._merge_ocr_lines(full_text, retry_text)
                sorted_blocks = self._merge_blocks(sorted_blocks, retry_blocks)
                word_count = max(word_count, retry_word_count)
                avg_confidence = max(avg_confidence, retry_confidence)

        # Phone photos of a thermal receipt are occasionally submitted sideways.
        # Tesseract does not auto-rotate them, and the result is usually a stream
        # of isolated digits.  Only retry clearly unreliable reads to avoid a
        # needless performance cost for normal uploads.
        if allow_rotation and (word_count < 4 or avg_confidence < 0.45):
            best_result = (full_text, avg_confidence, sorted_blocks, img_dims, word_count)
            for angle in (90, 270):
                candidate = self._run_tesseract(
                    image.rotate(angle, expand=True),
                    block_level=block_level,
                )
                if self._ocr_score(candidate) > self._ocr_score(best_result):
                    best_result = candidate
            full_text, avg_confidence, sorted_blocks, img_dims, word_count = best_result

        return full_text, round(avg_confidence, 4), sorted_blocks, img_dims

    def _apply_template_field_regions(
        self,
        image: Image.Image,
        template: BankTemplate,
        full_text: str,
        avg_confidence: float,
        sorted_blocks: list,
        word_count: int,
    ) -> tuple[str, float, list, int, set[str]]:
        """Retry difficult fields using small regions declared by the YAML."""
        applied: set[str] = set()
        for field, spec in template.ocr_field_regions.items():
            if not spec["always"] and template.extract_field(field, full_text) is not None:
                continue

            base_config = re.sub(
                r"(?:^|\s)--psm\s+\d+",
                "",
                settings.OCR_TESSERACT_CONFIG,
            ).strip()
            psms = spec.get("psms") or [spec["psm"]]
            configs: list[str] = []
            for psm in psms:
                config = base_config
                if psm is not None:
                    config = f"{config} --psm {psm}".strip()
                if spec["whitelist"]:
                    config = (
                        f"{config} -c tessedit_char_whitelist={spec['whitelist']}"
                    ).strip()
                configs.append(config)

            retry_result = None
            for region in spec.get("regions", [spec["region"]]):
                raw_crop = self._crop_normalised_region(image, region)
                for crop in self._field_region_variants(raw_crop, spec):
                    for config in configs:
                        candidate = self._run_tesseract(
                            crop,
                            block_level="line",
                            language=template.ocr_language or settings.OCR_TESSERACT_LANG,
                            config=config,
                        )
                        if template.extract_field(field, candidate[0]) is not None:
                            retry_result = candidate
                            break
                    if retry_result is not None:
                        break
                if retry_result is not None:
                    break

            if retry_result is None:
                continue

            retry_text, retry_confidence, retry_blocks, _dims, retry_words = retry_result

            if spec["priority"]:
                full_text = self._merge_ocr_lines(retry_text, full_text)
            else:
                full_text = self._merge_ocr_lines(full_text, retry_text)
            sorted_blocks = self._merge_blocks(sorted_blocks, retry_blocks)
            avg_confidence = max(avg_confidence, retry_confidence)
            word_count = max(word_count, retry_words)
            applied.add(field)

        return full_text, avg_confidence, sorted_blocks, word_count, applied

    @staticmethod
    def _field_region_variants(image: Image.Image, spec: dict) -> list[Image.Image]:
        """Build progressively stronger variants for faint text on colour cards."""
        scale = spec["scale"]
        contrast = spec["contrast"]

        def prepare(candidate: Image.Image) -> Image.Image:
            if scale > 1:
                candidate = candidate.resize(
                    (
                        max(1, round(candidate.width * scale)),
                        max(1, round(candidate.height * scale)),
                    ),
                    Image.LANCZOS,
                )
            if contrast != 1:
                candidate = ImageEnhance.Contrast(candidate).enhance(contrast)
            return candidate

        # Banco Guayaquil prints the date as pale pink over magenta. The green
        # channel provides substantially more separation than normal RGB or
        # luminance, while the first variants remain suitable for other banks.
        grayscale = ImageOps.autocontrast(image.convert("L"), cutoff=1)
        # Text on a normal white section is best read before colour-channel
        # experiments. A numeric whitelist identifies coloured card fields,
        # for which the thresholded variants should keep priority.
        binary_gray = grayscale.point([
            0 if value < 180 else 255
            for value in range(256)
        ])
        base_variants = (
            prepare(image.copy()),
            prepare(grayscale),
            prepare(binary_gray),
        )
        use_color_threshold = bool(spec.get("color_threshold", False))
        variants: list[Image.Image] = [] if use_color_threshold else list(base_variants)
        if image.mode == "RGB":
            green = ImageOps.autocontrast(image.getchannel("G"), cutoff=1)
            histogram = image.getchannel("G").histogram()
            target = sum(histogram) * 0.90
            accumulated = 0
            percentile = 0
            for percentile, count in enumerate(histogram):
                accumulated += count
                if accumulated >= target:
                    break
            threshold = max(55, min(150, percentile + 8))
            binary = image.getchannel("G").point([
                0 if value >= threshold else 255
                for value in range(256)
            ])
            # Prefer the colour-thresholded variants: normal contrast can
            # confuse a diagonal background stripe with the digit 6/8 and
            # produce a plausible but incorrect year.
            variants.extend((prepare(binary), prepare(ImageOps.invert(binary))))
            variants.extend((prepare(green), prepare(ImageOps.invert(green))))
        if use_color_threshold:
            variants.extend(base_variants)
        return variants

    @staticmethod
    def _may_need_date_retry(text: str) -> bool:
        if re.search(r"\b\d{1,2}[/\-\.]\d{1,2}[/\-\.]\d{2,4}\b", text):
            return False
        if re.search(r"\b\d{4}/[A-ZÁÉÍÓÚÑ]{3}/\d{2}\b", text, re.IGNORECASE):
            return False
        if re.search(
            r"\b(?:E[l1]\s*)?\d{1,2}\s+(?:de\s+)?(?:enero|febrero|marzo|abril|mayo|junio|julio|agosto"
            r"|septiembre|octubre|noviembre|diciembre)\s+(?:de\s+)?\d{4}\b",
            text,
            re.IGNORECASE,
        ):
            return False
        if re.search(
            r"\b\d{1,2}\s+(?:ene|feb|mar|abr|may|jun|jul|ago|sep|sept|oct|nov|dic)"
            r"[a-záéíóúñ]*\.?\s+\d{4}\b",
            text,
            re.IGNORECASE,
        ):
            return False
        return True

    @staticmethod
    def _contains_date_candidate(text: str) -> bool:
        patterns = (
            r"\bfecha\b",
            r"\b\d{1,2}[/\-\.]\d{1,2}[/\-\.]\d{2,4}\b",
            r"\b\d{4}/[A-ZÁÉÍÓÚÑ]{3}/\d{2}\b",
            r"\b\d{1,2}\s+de\s+[a-záéíóúñ]+\s+de\s+\d{4}\b",
        )
        return any(re.search(pattern, text, re.IGNORECASE) for pattern in patterns)

    @staticmethod
    def _merge_ocr_lines(primary: str, secondary: str) -> str:
        def normalise(line: str) -> str:
            return re.sub(r"\s+", " ", line.strip()).lower()

        # Preserve repeated lines within each OCR source. They can represent
        # distinct fields (for example, the same person as sender and receiver).
        # Only suppress lines from the secondary pass that were already
        # supplied by the primary pass.
        lines: list[str] = []
        primary_keys: set[str] = set()
        for line in (primary or "").splitlines():
            cleaned = line.strip()
            if not cleaned:
                continue
            lines.append(cleaned)
            primary_keys.add(normalise(cleaned))

        for line in (secondary or "").splitlines():
            cleaned = line.strip()
            if not cleaned:
                continue
            if normalise(cleaned) in primary_keys:
                continue
            lines.append(cleaned)
        return "\n".join(lines)

    @staticmethod
    def _merge_blocks(primary: list, secondary: list) -> list:
        merged: list = []
        seen: set[tuple] = set()
        for block in primary + secondary:
            key = (
                re.sub(r"\s+", " ", str(block.get("text", "")).strip()).lower(),
                round(float(block.get("cx", 0)) / 8),
                round(float(block.get("cy", 0)) / 8),
            )
            if key in seen:
                continue
            seen.add(key)
            merged.append(block)
        merged.sort(key=lambda block: (block["cy"], block["cx"]))
        return merged

    @staticmethod
    def _is_guayaquil_transfer_card(text: str) -> bool:
        upper = (text or "").upper()
        stable_card_markers = (
            bool(re.search(
                r"TRANSFERENCIA\s+LLEGAR[ÁA]\s+DE\s+FORMA\s+INMEDIATA",
                upper,
            ))
            and "VALOR DEBITADO" in upper
        )
        institutions = (
            "TRANSFERENCIA A OTRAS INSTITUCIONES" in upper
            and "FINANCIERAS" in upper
        )
        internal_accounts = bool(re.search(
            r"TRANSFERENCIA\s+INTERNA\s+OTRAS\s+(?:CTAS|CUENTAS)",
            upper,
        ))
        return stable_card_markers or institutions or internal_accounts

    @staticmethod
    def _crop_guayaquil_transfer_card(image: Image.Image) -> Image.Image:
        width, height = image.size
        return image.crop((
            int(width * 0.03),
            int(height * 0.14),
            int(width * 0.97),
            int(height * 0.41),
        ))

    def _run_tesseract(
        self,
        image: Image.Image,
        *,
        block_level: str,
        language: Optional[str] = None,
        config: Optional[str] = None,
    ) -> Tuple[str, float, list, tuple, int]:
        pytesseract = self._configure_tesseract()
        if block_level not in {"line", "word"}:
            raise ValueError("block_level must be 'line' or 'word'.")

        try:
            data = pytesseract.image_to_data(
                image,
                lang=language or settings.OCR_TESSERACT_LANG,
                config=config or settings.OCR_TESSERACT_CONFIG,
                output_type=pytesseract.Output.DICT,
                timeout=settings.OCR_TIMEOUT_SECONDS,
            )
        except RuntimeError as exc:
            message = str(exc)
            if "timeout" in message.lower():
                raise TimeoutError(
                    f"Tesseract OCR exceeded {settings.OCR_TIMEOUT_SECONDS} seconds."
                ) from exc
            raise RuntimeError(f"Tesseract OCR failed: {message}") from exc

        words = self._extract_tesseract_words(data)
        line_blocks = self._group_words_by_line(words)
        full_text = "\n".join(block["text"] for block in line_blocks)
        confidences = [word["conf"] for word in words if word["conf"] >= 0]
        avg_confidence = sum(confidences) / len(confidences) if confidences else 0.0
        blocks = line_blocks if block_level == "line" else words
        blocks.sort(key=lambda block: (block["cy"], block["cx"]))
        return full_text, avg_confidence, blocks, image.size, len(words)

    @staticmethod
    def _extract_tesseract_words(data: dict) -> list[dict]:
        words: list[dict] = []
        total = len(data.get("text", []))
        for idx in range(total):
            text = str(data["text"][idx] or "").strip()
            if not text:
                continue
            conf = OCRService._parse_confidence(data.get("conf", ["-1"])[idx])
            left = OCRService._parse_int(data.get("left", [0])[idx])
            top = OCRService._parse_int(data.get("top", [0])[idx])
            width = OCRService._parse_int(data.get("width", [0])[idx])
            height = OCRService._parse_int(data.get("height", [0])[idx])
            words.append({
                "text": text,
                "cx": left + width / 2.0,
                "cy": top + height / 2.0,
                "conf": conf,
                "left": left,
                "top": top,
                "right": left + width,
                "bottom": top + height,
                "line_key": (
                    data.get("page_num", [0])[idx],
                    data.get("block_num", [0])[idx],
                    data.get("par_num", [0])[idx],
                    data.get("line_num", [0])[idx],
                ),
            })
        return words

    @staticmethod
    def _group_words_by_line(words: list[dict]) -> list[dict]:
        grouped: dict[tuple, list[dict]] = {}
        for word in words:
            grouped.setdefault(word["line_key"], []).append(word)

        lines: list[dict] = []
        for line_words in grouped.values():
            line_words.sort(key=lambda word: word["left"])
            left = min(word["left"] for word in line_words)
            top = min(word["top"] for word in line_words)
            right = max(word["right"] for word in line_words)
            bottom = max(word["bottom"] for word in line_words)
            confidences = [word["conf"] for word in line_words if word["conf"] >= 0]
            lines.append({
                "text": " ".join(word["text"] for word in line_words),
                "cx": (left + right) / 2.0,
                "cy": (top + bottom) / 2.0,
                "conf": sum(confidences) / len(confidences) if confidences else 0.0,
            })
        lines.sort(key=lambda block: (block["cy"], block["cx"]))
        return lines

    @staticmethod
    def _parse_confidence(value) -> float:
        try:
            confidence = float(value)
        except (TypeError, ValueError):
            return -1.0
        return confidence / 100.0 if confidence >= 0 else -1.0

    @staticmethod
    def _parse_int(value) -> int:
        try:
            return int(float(value))
        except (TypeError, ValueError):
            return 0

    @staticmethod
    def _ocr_score(result: Tuple[str, float, list, tuple, int]) -> float:
        _text, confidence, _blocks, _dims, word_count = result
        return word_count + confidence

    # ------------------------------------------------------------------
    # Account-movement PDF processing
    # ------------------------------------------------------------------

    def extract_account_movements(self, pdf_bytes: bytes) -> list[dict]:
        """
        Read every page of the Banco Bolivariano movement-statement template.

        The document is a scanned table, therefore positional OCR blocks are
        used to identify the FECHA, (+/-), VALOR and DESCRIPCIÓN columns. Only
        positive rows are returned; the caller can safely treat them as income.
        """
        # Banco Bolivariano's exported PDF contains a text layer. Parsing that
        # layer is both faster and more accurate than running vision OCR over
        # every page. Image OCR is reserved for scanned PDFs without text.
        native_records = self._extract_account_movements_from_pdf_text(pdf_bytes)
        if native_records:
            return native_records

        from src.utils.image_processor import pdf_to_images

        records: list[dict] = []
        for page_number, page in enumerate(pdf_to_images(pdf_bytes), start=1):
            # This fixed template keeps the useful table in the middle of the
            # landscape page. Cropping avoids OCR work on logos, headers and
            # legal footer text and materially reduces processing time.
            image_bytes = self._prepare_movement_table_image(page)
            raw_text, _confidence, blocks, dimensions = self.process_image(
                image_bytes, allow_rotation=False, block_level="word"
            )
            page_records = self._extract_movement_rows_from_blocks(blocks, dimensions)
            if not page_records:
                # The supplied template uses alternating dark rows. A high
                # contrast/inverted retry makes the small FECHA and (+/-)
                # cells readable when the normal OCR pass misses them.
                enhanced_image = self._enhance_movement_image(image_bytes)
                raw_text, _confidence, blocks, dimensions = self.process_image(
                    enhanced_image, allow_rotation=False, block_level="word"
                )
                page_records = self._extract_movement_rows_from_blocks(blocks, dimensions)
            if not page_records:
                # Fallback for unusually fragmented OCR output. It remains in
                # this OCR service, never in the backend application.
                page_records = self._extract_movement_rows_from_text(raw_text)
            for row_number, record in enumerate(page_records, start=1):
                # Do not deduplicate across pages: two owners can pay the same
                # amount on the same date with the same bank description.
                records.append({
                    **record,
                    "source_page": page_number,
                    "source_row": row_number,
                })
        return sorted(records, key=lambda record: (
            record["payment_date"], record["source_page"], record["source_row"]
        ))

    def _extract_account_movements_from_pdf_text(self, pdf_bytes: bytes) -> list[dict]:
        """Fast path for the known PDF template when it exposes a text layer."""
        try:
            import fitz  # PyMuPDF

            document = fitz.open(stream=pdf_bytes, filetype="pdf")
            try:
                records: list[dict] = []
                for page_number, page in enumerate(document, start=1):
                    page_records = self._extract_movement_rows_from_text(page.get_text("text"))
                    for row_number, record in enumerate(page_records, start=1):
                        records.append({
                            **record,
                            "source_page": page_number,
                            "source_row": row_number,
                        })
                return sorted(records, key=lambda record: (
                    record["payment_date"], record["source_page"], record["source_row"]
                ))
            finally:
                document.close()
        except Exception:
            # A scan may not expose text; it is handled by the OCR fallback.
            return []

    @staticmethod
    def _prepare_movement_table_image(image_bytes: bytes) -> bytes:
        """Crop the known table area of the movement-statement template."""
        image = Image.open(io.BytesIO(image_bytes)).convert("RGB")
        top = int(image.height * 0.26)
        bottom = int(image.height * 0.85)
        image = image.crop((0, top, image.width, bottom))
        buffer = io.BytesIO()
        image.save(buffer, format="PNG", optimize=True)
        return buffer.getvalue()

    @staticmethod
    def _enhance_movement_image(image_bytes: bytes) -> bytes:
        """Increase contrast for the dark alternating rows in the statement."""
        image = Image.open(io.BytesIO(image_bytes)).convert("L")
        image = ImageOps.autocontrast(image, cutoff=1)
        image = ImageOps.invert(image)
        image = ImageEnhance.Contrast(image).enhance(2.5)
        buffer = io.BytesIO()
        image.save(buffer, format="PNG", optimize=True)
        return buffer.getvalue()

    @staticmethod
    def _movement_amount(value: str) -> Optional[float]:
        cleaned = re.sub(r"[^0-9,\.]", "", value or "")
        if not cleaned:
            return None
        if "," in cleaned and "." in cleaned:
            cleaned = cleaned.replace(",", "")
        else:
            cleaned = cleaned.replace(",", ".")
        try:
            amount = float(cleaned)
        except ValueError:
            return None
        return amount if amount > 0 else None

    @classmethod
    def _as_iso_date(cls, value: str) -> Optional[str]:
        normalized = re.sub(r"\s+", "", value or "")
        match = re.search(r"\b(\d{2})/(\d{2})/(\d{4})\b", normalized)
        if not match:
            return None
        month, day, year = match.groups()
        # The bank statement uses MM/DD/YYYY (the range in the sample is
        # 05/01/2026–05/30/2026). Keep this interpretation in both paths.
        if not 1 <= int(day) <= 31 or not 1 <= int(month) <= 12:
            return None
        return f"{year}-{month}-{day}"

    @staticmethod
    def _looks_like_income(description: str) -> bool:
        """Conservative fallback when OCR loses the small + glyph."""
        text = (description or "").upper()
        income_terms = (
            "DEPOSITO", "DEPÓSITO", "TRANSFERENCIA RECIBIDA", "ABONO",
            "CREDITO", "CRÉDITO", "PAGO DIRECTO", "NC PAGO",
        )
        expense_terms = ("CARGO", "DEBITO", "DÉBITO", "COMISION", "COMISIÓN", "PAGO TERCEROS")
        return any(term in text for term in income_terms) and not any(term in text for term in expense_terms)

    def _extract_movement_rows_from_blocks(self, blocks: list, dimensions: tuple) -> list[dict]:
        width, height = dimensions
        if not blocks or not width or not height:
            return []

        # Tesseract can split a date into multiple blocks. Grouping by visual
        # row first lets us rebuild FECHA before looking for its columns.
        grouped_rows: list[list[dict]] = []
        row_tolerance = max(16, height * 0.014)
        for block in sorted(blocks, key=lambda item: (item["cy"], item["cx"])):
            if not grouped_rows or abs(block["cy"] - grouped_rows[-1][0]["cy"]) > row_tolerance:
                grouped_rows.append([block])
            else:
                grouped_rows[-1].append(block)

        rows: list[dict] = []
        for row_blocks in grouped_rows:
            row_blocks.sort(key=lambda block: block["cx"])
            date_text = " ".join(
                block["text"] for block in row_blocks if block["cx"] <= width * 0.32
            )
            payment_date = self._as_iso_date(date_text)
            if not payment_date:
                continue
            sign_blocks = [
                block for block in row_blocks
                if width * 0.36 <= block["cx"] <= width * 0.54
            ]
            sign_text = " ".join(block["text"] for block in sign_blocks)

            # VALOR is in the fixed column immediately to the right of (+/-).
            # Later numeric cells are the two balances and must not be used.
            amount = None
            for block in row_blocks:
                if not (width * 0.48 <= block["cx"] < width * 0.67):
                    continue
                amount = self._movement_amount(block["text"])
                if amount is not None:
                    break
            if amount is None:
                continue

            description = " ".join(
                block["text"].strip()
                for block in row_blocks
                if block["cx"] >= width * 0.76 and block["text"].strip()
            ).strip()
            if "-" in sign_text or "−" in sign_text or "—" in sign_text:
                continue
            if "+" not in sign_text and "＋" not in sign_text and not self._looks_like_income(description):
                continue
            rows.append({
                "payment_date": payment_date,
                "sign": "+",
                "amount": amount,
                "description": description,
            })
        return [row for row in rows if row["payment_date"]]

    def _extract_movement_rows_from_text(self, raw_text: str) -> list[dict]:
        """Parse the line-oriented FECHA … (+/-) … DESCRIPCIÓN template."""
        text = re.sub(r"\r", "\n", raw_text or "")
        row_pattern = re.compile(
            r"(?ms)^\s*\d+\s*\n\s*(\d{2}/\d{2}/\d{4})\s*\n(.*?)"
            r"(?=^\s*\d+\s*\n\s*\d{2}/\d{2}/\d{4}\s*$|\Z)"
        )
        rows: list[dict] = []
        for date_match in row_pattern.finditer(text):
            payment_date = self._as_iso_date(date_match.group(1))
            if not payment_date:
                continue
            block = date_match.group(2)
            sign_match = re.search(r"(?m)^\s*([+＋−—-])\s*$", block)
            if not sign_match or sign_match.group(1) not in ("+", "＋"):
                continue
            after_sign = block[sign_match.end():]
            amounts = list(re.finditer(r"(?:\d{1,3}(?:[.,]\d{3})+|\d+)[.,]\d{2}", after_sign))
            amount = self._movement_amount(amounts[0].group(0)) if amounts else None
            if amount is None:
                continue
            last_balance = amounts[min(2, len(amounts) - 1)]
            description = re.sub(r"\s+", " ", after_sign[last_balance.end():]).strip()
            description = re.split(
                r"(?:Página\s+de|Movimientos de cuenta|Conocer de las penas)", description, maxsplit=1
            )[0].strip()
            rows.append({
                "payment_date": payment_date,
                "sign": "+",
                "amount": amount,
                "description": description,
            })
        return [row for row in rows if row["payment_date"]]

    def extract_payment_data(
        self,
        raw_text: str,
        confidence: float,
        sorted_blocks: list | None = None,
        img_dims: tuple | None = None,
        *,
        template: Optional[BankTemplate] = None,
    ) -> ExtractedPaymentData:
        template = template or template_registry.find_best_template(raw_text)

        def _get(field: str, fallback):
            """
            Lookup priority:
              1. Positional (layout.fields) if the template defines it
              2. Regex (fields) if the template defines it
              3. Generic fallback method
            """
            if template:
                # 1. Use a template calculation when the displayed amount can
                # be reconstructed from more reliable values.
                val = template.extract_computed_field(field, raw_text)
                if val is not None:
                    return val
                # 2. Try positional extraction first
                if field in template.layout_fields and sorted_blocks is not None:
                    val = template.extract_field_positional(field, sorted_blocks, img_dims or (0, 0))
                    if val is not None:
                        return val
                # 3. Try regex patterns
                val = template.extract_field(field, raw_text)
                if val is not None:
                    return val
                # 4. Use a value fixed by the document format (for example,
                # Ecuadorian receipts that use "$" without printing "USD").
                val = template.default_for(field)
                if val is not None:
                    return val
                if template.strict_fields:
                    return None
            return fallback(raw_text)

        # Payment type: template can hard-code it, otherwise auto-detect
        if template and template.payment_type:
            payment_type = PaymentType(template.payment_type)
        else:
            payment_type = self._detect_payment_type(raw_text)

        # Bank: prefer template's bank_name, fall back to keyword scan
        bank = template.bank_name if (template and template.bank_name) else self._extract_bank(raw_text)

        return ExtractedPaymentData(
            raw_text=raw_text,
            payment_type=payment_type,
            amount=_get("amount", self._extract_amount),
            currency=_get("currency", self._extract_currency),
            date=self._clean_date(_get("date", self._extract_date)),
            reference_number=_get("reference_number", self._extract_reference),
            origin_account=_get("origin_account", self._extract_origin_account),
            destination_account=_get("destination_account", self._extract_destination_account),
            bank=bank,
            sender_name=self._clean_party_name(_get("sender_name", self._extract_sender)),
            receiver_name=self._clean_party_name(_get("receiver_name", self._extract_receiver)),
            confidence_score=confidence,
            matched_template=template.id if template else None,
        )

    # ------------------------------------------------------------------
    # Extraction helpers
    # ------------------------------------------------------------------

    def _detect_payment_type(self, text: str) -> PaymentType:
        lower = text.lower()
        if any(kw in lower for kw in ["transferencia", "transfer", "trf", "enviado", "envio"]):
            return PaymentType.TRANSFER
        if any(kw in lower for kw in ["depósito", "deposito", "deposit", "depósito en efectivo"]):
            return PaymentType.DEPOSIT
        return PaymentType.UNKNOWN

    def _extract_amount(self, text: str) -> Optional[str]:
        patterns = [
            r"(?:valor\s+debitado)[:\s\n]*\$?\s*([\d,\.]+)",
            r"(?:enviaste)[:\s\n]*\$?\s*([\d,\.]+)",
            r"(?:monto|importe|amount|total|valor|subtotal)[:\s$]*\$?\s*([\d,\.]+)",
            r"\$\s*([\d,\.]{3,})",
            r"([\d,\.]{3,})\s*(?:USD|MXN|COP|PEN|ARS|CLP|BRL|EUR)",
        ]
        for pattern in patterns:
            m = re.search(pattern, text, re.IGNORECASE)
            if m:
                return m.group(1).strip()
        return None

    def _extract_currency(self, text: str) -> Optional[str]:
        m = re.search(
            r"\b(USD|MXN|COP|PEN|ARS|CLP|BRL|EUR|GTQ|HNL|NIO|CRC|PAB|DOP|BOB|PYG|UYU)\b",
            text,
            re.IGNORECASE,
        )
        return m.group(1).upper() if m else None

    def _extract_date(self, text: str) -> Optional[str]:
        patterns = [
            r"\b(\d{1,2}[/\-\.]\d{1,2}[/\-\.]\d{2,4})\b",
            r"\b(\d{4}[/\-\.]\d{1,2}[/\-\.]\d{1,2})\b",
            r"\b(\d{4}/[A-ZÁÉÍÓÚÑ]{3}/\d{2})\b",
            r"\b(?:E[l1]\s*)?(\d{1,2}\s+de\s+(?:enero|febrero|marzo|abril|mayo|junio|julio|agosto"
            r"|septiembre|octubre|noviembre|diciembre)\s+de\s+\d{4})\b",
            r"\b(\d{1,2}\s+(?:enero|febrero|marzo|abril|mayo|junio|julio|agosto"
            r"|septiembre|octubre|noviembre|diciembre)\s+\d{2,4})\b",
        ]
        for pattern in patterns:
            m = re.search(pattern, text, re.IGNORECASE)
            if m:
                return self._clean_date(m.group(1).strip())
        return None

    @staticmethod
    def _clean_date(value: Optional[str]) -> Optional[str]:
        if not value:
            return None
        cleaned = re.sub(r"\s+", " ", value).strip()
        cleaned = re.sub(r"^(?:E[l1]\s*)?(?=\d{1,2}\s+de\s+)", "", cleaned, flags=re.IGNORECASE)
        # Tesseract can merge the preposition with a month ("dejunio").
        cleaned = re.sub(
            r"\bde(?=enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)",
            "de ",
            cleaned,
            flags=re.IGNORECASE,
        )
        return cleaned or None

    @staticmethod
    def _clean_party_name(value: Optional[str]) -> Optional[str]:
        """Return names as one field even when narrow receipts wrap a line."""
        if not value:
            return None
        cleaned = re.sub(r"\s+", " ", value).strip()
        return cleaned or None

    def _extract_reference(self, text: str) -> Optional[str]:
        patterns = [
            r"(?:referencia|ref\.?|folio|operaci[oó]n|n[uú]mero|no\.?|#)[:\s]*([A-Z0-9\-]{6,30})",
            r"(?:clave|folio)\s+(?:de\s+)?(?:rastreo|seguimiento)[:\s]*([A-Z0-9]{18,22})",
            r"(?:comprobante)[:\s#]*([A-Z0-9\-]{6,20})",
        ]
        for pattern in patterns:
            m = re.search(pattern, text, re.IGNORECASE)
            if m:
                return m.group(1).strip()
        return None

    def _extract_origin_account(self, text: str) -> Optional[str]:
        patterns = [
            r"(?:cuenta\s+origen|origen|from\s+account|cuenta\s+emisora)[:\s]*([*\dX]{8,20})",
            r"(?:de\s+la\s+cuenta)[:\s]*([*\dX]{8,20})",
        ]
        for pattern in patterns:
            m = re.search(pattern, text, re.IGNORECASE)
            if m:
                return m.group(1).strip()
        return None

    def _extract_destination_account(self, text: str) -> Optional[str]:
        patterns = [
            r"(?:cuenta\s+destino|destino|to\s+account|cuenta\s+beneficiaria)[:\s]*([*\dX]{8,20})",
            r"(?:a\s+la\s+cuenta)[:\s]*([*\dX]{8,20})",
            r"(?:clabe)[:\s]*(\d{18})",
        ]
        for pattern in patterns:
            m = re.search(pattern, text, re.IGNORECASE)
            if m:
                return m.group(1).strip()
        return None

    def _extract_bank(self, text: str) -> Optional[str]:
        bank_keywords = [
            # Ecuador
            "Banco Guayaquil", "Banco Pichincha", "Banco del Pacífico",
            "Banco Bolivariano", "JEP",
            # Mexico
            "BBVA", "Bancomer", "Banamex", "Citibanamex", "Santander", "HSBC",
            "Banorte", "Scotiabank", "Inbursa", "Banco Azteca", "Azteca",
            "BanBajío", "Banregio", "Afirme", "Multiva", "Bansí",
            "Hey Banco", "Nu México", "Nubank",
            # Colombia
            "Bancolombia", "Davivienda", "Daviplata", "Nequi", "Banco de Bogotá",
            "Banco Popular", "Itaú", "Colpatria",
            # Peru
            "BCP", "Interbank", "BBVA Continental", "BanBif", "Banbif",
            # Chile
            "Banco de Chile", "BancoEstado", "BCI",
            # Brazil
            "Bradesco", "Itaú", "Caixa",
            # Generic
            "Transferencia STP",
        ]
        # Logos and narrow screenshots frequently split the bank name across
        # lines (for example, "Banco\nGuayaquil").
        text_upper = re.sub(r"\s+", " ", text.upper())
        for bank in bank_keywords:
            if bank.upper() in text_upper:
                return bank
        return None

    def _extract_sender(self, text: str) -> Optional[str]:
        patterns = [
            r"(?:ordenante|remitente|emisor|pagador|de)[:\s]+([A-ZÁÉÍÓÚÑ][a-záéíóúñA-Z\s]{4,40})",
        ]
        for pattern in patterns:
            m = re.search(pattern, text, re.IGNORECASE)
            if m:
                return m.group(1).strip()
        return None

    def _extract_receiver(self, text: str) -> Optional[str]:
        patterns = [
            r"(?:beneficiario|receptor|destinatario|para)[:\s]+([A-ZÁÉÍÓÚÑ][a-záéíóúñA-Z\s]{4,40})",
        ]
        for pattern in patterns:
            m = re.search(pattern, text, re.IGNORECASE)
            if m:
                return m.group(1).strip()
        return None


# Module-level singleton used by routes
ocr_service = OCRService.get_instance()

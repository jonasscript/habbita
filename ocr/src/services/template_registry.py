"""
Template registry — loads YAML bank templates and matches them against raw OCR text.

Each YAML file in src/templates/ defines how to identify a specific bank's receipt
and which regex patterns to use for each field, providing more accurate extraction
than the generic fallback patterns.
"""

from __future__ import annotations

import logging
import re
import unicodedata
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Optional

import yaml

TEMPLATES_DIR = Path(__file__).parent.parent / "templates"
LOGGER = logging.getLogger(__name__)


def _normalise_match_text(value: str) -> str:
    """Make template identification tolerant to accents and OCR whitespace."""
    decomposed = unicodedata.normalize("NFKD", str(value or ""))
    without_accents = "".join(
        character
        for character in decomposed
        if not unicodedata.combining(character)
    )
    return re.sub(r"\s+", " ", without_accents).strip().casefold()


class BankTemplate:
    """Represents a single bank receipt template loaded from a YAML file."""

    def __init__(self, data: dict) -> None:
        self.id: str = data["id"]
        self.name: str = data["name"]
        self.aliases: list[str] = [
            str(alias).strip()
            for alias in data.get("aliases", [])
            if str(alias).strip()
        ]
        self.bank_name: Optional[str] = data.get("bank_name")
        self.payment_type: Optional[str] = data.get("payment_type")  # overrides auto-detect
        # Do not guess fields not present in a template when the document is
        # too degraded for a generic regex to be trustworthy.
        self.strict_fields: bool = bool(data.get("strict_fields", False))

        identify = data.get("identify", {})
        self._required: list[str] = [
            _normalise_match_text(keyword)
            for keyword in identify.get("required", [])
        ]
        self._optional: list[str] = [
            _normalise_match_text(keyword)
            for keyword in identify.get("optional", [])
        ]

        # field_name → list[regex_pattern_str]  (keyword-based extraction)
        self.fields: dict[str, list[str]] = data.get("fields", {})
        # Values known for the whole document type, such as USD for Ecuadorian
        # bank receipts that display only the "$" symbol.
        self.defaults: dict[str, str] = data.get("defaults", {})
        # Derived values used by formats that show a debit total and a fee,
        # but whose primary amount is hard for OCR to read.
        self.computed_fields: dict[str, dict] = data.get("computed_fields", {})

        # layout section → positional extraction support
        layout = data.get("layout", {})
        self.layout_sort: str = layout.get("sort", "top_to_bottom")
        # field_name → {index?, anchor?, extract?}
        self.layout_fields: dict[str, dict] = layout.get("fields", {})

        # Optional OCR execution hints. They are deliberately separate from
        # field extraction: a template may keep using the generic full-image
        # OCR while another can opt into a faster, known-layout pass.
        ocr = data.get("ocr", {})
        self.ocr_language: Optional[str] = ocr.get("language")
        self.ocr_psm: Optional[int] = self._safe_int(ocr.get("psm"))
        self.ocr_max_dimension: Optional[int] = self._safe_dimension(
            ocr.get("max_dimension")
        )
        self.ocr_region: Optional[tuple[float, float, float, float]] = self._normalised_region(
            ocr.get("content_region")
        )
        self.ocr_required_fields: list[str] = [
            str(field).strip()
            for field in ocr.get("required_fields", [])
            if str(field).strip()
        ]
        self.ocr_min_confidence: float = self._safe_confidence(
            ocr.get("min_confidence", 0.55)
        )
        self.ocr_field_regions: dict[str, dict] = self._field_regions(
            ocr.get("field_regions", {})
        )

    @staticmethod
    def _safe_int(value) -> Optional[int]:
        try:
            parsed = int(value)
        except (TypeError, ValueError):
            return None
        return parsed if 3 <= parsed <= 13 else None

    @staticmethod
    def _safe_confidence(value) -> float:
        try:
            parsed = float(value)
        except (TypeError, ValueError):
            return 0.55
        return min(max(parsed, 0.0), 1.0)

    @staticmethod
    def _safe_dimension(value) -> Optional[int]:
        try:
            parsed = int(value)
        except (TypeError, ValueError):
            return None
        return parsed if 300 <= parsed <= 4000 else None

    @staticmethod
    def _normalised_region(value) -> Optional[tuple[float, float, float, float]]:
        if not isinstance(value, (list, tuple)) or len(value) != 4:
            return None
        try:
            left, top, right, bottom = (float(item) for item in value)
        except (TypeError, ValueError):
            return None
        if not (0 <= left < right <= 1 and 0 <= top < bottom <= 1):
            return None
        return left, top, right, bottom

    @classmethod
    def _field_regions(cls, value) -> dict[str, dict]:
        if not isinstance(value, dict):
            return {}
        parsed: dict[str, dict] = {}
        for field, raw_spec in value.items():
            if not isinstance(raw_spec, dict):
                continue
            regions: list[tuple[float, float, float, float]] = []
            region = cls._normalised_region(raw_spec.get("region"))
            if region is not None:
                regions.append(region)
            raw_regions = raw_spec.get("regions", [])
            if isinstance(raw_regions, (list, tuple)):
                for raw_region in raw_regions:
                    candidate_region = cls._normalised_region(raw_region)
                    if candidate_region is not None and candidate_region not in regions:
                        regions.append(candidate_region)
            if not regions:
                continue
            try:
                scale = min(max(float(raw_spec.get("scale", 1.0)), 1.0), 4.0)
                contrast = min(max(float(raw_spec.get("contrast", 1.0)), 0.5), 5.0)
            except (TypeError, ValueError):
                continue
            primary_psm = cls._safe_int(raw_spec.get("psm"))
            psms: list[int] = []
            if primary_psm is not None:
                psms.append(primary_psm)
            raw_psms = raw_spec.get("psms", [])
            if isinstance(raw_psms, (list, tuple)):
                for raw_psm in raw_psms:
                    candidate_psm = cls._safe_int(raw_psm)
                    if candidate_psm is not None and candidate_psm not in psms:
                        psms.append(candidate_psm)
            parsed[str(field)] = {
                # ``region`` remains available for backwards compatibility;
                # new templates can supply ordered fallback ``regions``.
                "region": regions[0],
                "regions": regions,
                "psm": primary_psm,
                "psms": psms,
                "scale": scale,
                "contrast": contrast,
                "whitelist": str(raw_spec.get("whitelist", "")).strip(),
                "color_threshold": bool(raw_spec.get("color_threshold", False)),
                "always": bool(raw_spec.get("always", False)),
                "priority": bool(raw_spec.get("priority", True)),
            }
        return parsed

    @property
    def supports_fast_ocr(self) -> bool:
        """Whether this template explicitly opted into the single-pass path."""
        return bool(
            self.ocr_language
            or self.ocr_psm
            or self.ocr_max_dimension
            or self.ocr_region
        )

    # ------------------------------------------------------------------
    # Matching
    # ------------------------------------------------------------------

    def match_score(self, text: str) -> float:
        """
        Return a score > 0 if this template matches the text, 0 otherwise.

        Score formula:
          - 1.0  base (if ALL required keywords found)
          - +0.2 per optional keyword found
        """
        lower = _normalise_match_text(text)
        if not self._required:
            return 0.0
        if not all(kw in lower for kw in self._required):
            return 0.0

        score = 1.0
        for kw in self._optional:
            if kw in lower:
                score += 0.2
        return round(score, 2)

    # ------------------------------------------------------------------
    # Field extraction
    # ------------------------------------------------------------------

    def extract_field(self, field_name: str, text: str) -> Optional[str]:
        """Try each pattern for *field_name* and return first match, or None."""
        flags = re.IGNORECASE | re.DOTALL
        for pattern in self.fields.get(field_name, []):
            try:
                m = re.search(pattern, text, flags)
                if m:
                    return m.group(1).strip()
            except re.error:
                continue
        return None

    def default_for(self, field_name: str) -> Optional[str]:
        """Return a template-defined value when the receipt omits the label."""
        value = self.defaults.get(field_name)
        return str(value) if value is not None else None

    def extract_computed_field(self, field_name: str, text: str) -> Optional[str]:
        """Calculate a field according to a template-defined operation."""
        spec = self.computed_fields.get(field_name)
        if not spec or spec.get("operation") != "subtract":
            return None

        def _number(patterns: list[str]) -> Optional[Decimal]:
            for pattern in patterns:
                try:
                    match = re.search(pattern, text, re.IGNORECASE | re.DOTALL)
                except re.error:
                    continue
                if not match:
                    continue
                value = match.group(1).replace(",", "")
                try:
                    return Decimal(value)
                except InvalidOperation:
                    continue
            return None

        minuend = _number(spec.get("minuend", []))
        subtrahend = _number(spec.get("subtrahend", []))
        if minuend is None or subtrahend is None:
            return None
        return f"{minuend - subtrahend:.2f}"

    def extract_field_positional(
        self,
        field_name: str,
        sorted_blocks: list,
        img_dims: tuple,
    ) -> Optional[str]:
        """
        Extract *field_name* using positional block layout defined in the template's
        ``layout.fields`` section.

        Each field spec in the YAML can have:
        - ``index: N``        — Nth block in the sorted list (0-based).
        - ``anchor: top_right`` — Rightmost block within the top 25 % of the image.
        - ``extract: pattern``  — Optional regex applied to the raw block text;
                                   group(1) is returned.  If it doesn't match,
                                   the full block text is returned.
        """
        spec = self.layout_fields.get(field_name)
        if spec is None or not sorted_blocks:
            return None

        img_width, img_height = img_dims if img_dims else (0, 0)
        raw_text: Optional[str] = None

        # ── Anchor-based selection ──────────────────────────────────────────
        anchor = spec.get("anchor")
        if anchor == "top_right":
            top_pct = spec.get("top_region_pct", 0.25)
            top_region = [b for b in sorted_blocks if img_height and b["cy"] < img_height * top_pct]
            if top_region:
                raw_text = max(top_region, key=lambda b: b["cx"])["text"]
            else:
                # Fallback: global rightmost block
                raw_text = max(sorted_blocks, key=lambda b: b["cx"])["text"]

        # ── Index-based selection ───────────────────────────────────────────
        elif "index" in spec:
            idx = int(spec["index"])
            if 0 <= idx < len(sorted_blocks):
                raw_text = sorted_blocks[idx]["text"]

        if raw_text is None:
            return None

        # ── Optional regex post-processing ─────────────────────────────────
        extract_pat = spec.get("extract")
        if extract_pat:
            try:
                m = re.search(extract_pat, raw_text, re.IGNORECASE)
                if m:
                    return m.group(1).strip()
            except re.error:
                pass

        return raw_text.strip()


# ---------------------------------------------------------------------------
# Registry
# ---------------------------------------------------------------------------

class TemplateRegistry:
    """Singleton registry that loads all YAML templates and picks the best match."""

    _instance: Optional["TemplateRegistry"] = None

    def __init__(self) -> None:
        self._templates: list[BankTemplate] = []
        self._templates_by_id: dict[str, BankTemplate] = {}
        self._revision = 0
        self._load_templates()

    @classmethod
    def get_instance(cls) -> "TemplateRegistry":
        if cls._instance is None:
            cls._instance = cls()
        return cls._instance

    # ------------------------------------------------------------------
    # Loading
    # ------------------------------------------------------------------

    def _load_templates(self) -> None:
        if not TEMPLATES_DIR.exists():
            return
        # Bank families can be grouped in descriptive subdirectories without
        # changing their stable template ids.
        for path in sorted(TEMPLATES_DIR.rglob("*.yaml")):
            try:
                with path.open(encoding="utf-8") as f:
                    data = yaml.safe_load(f)
                template = BankTemplate(data)
                if template.id in self._templates_by_id:
                    LOGGER.warning("Duplicate OCR template id ignored: %s", template.id)
                    continue
                self._templates.append(template)
                self._templates_by_id[template.id] = template
                for alias in template.aliases:
                    if alias in self._templates_by_id:
                        LOGGER.warning("Duplicate OCR template alias ignored: %s", alias)
                        continue
                    self._templates_by_id[alias] = template
                LOGGER.info("Loaded OCR template: %s", data.get("id"))
            except Exception as exc:  # noqa: BLE001
                LOGGER.warning("Failed to load OCR template %s: %s", path.name, exc)

    def reload(self) -> None:
        """Reload all templates from disk (useful for hot-reload in development)."""
        self._templates.clear()
        self._templates_by_id.clear()
        self._revision += 1
        self._load_templates()

    # ------------------------------------------------------------------
    # Matching
    # ------------------------------------------------------------------

    def find_best_template(self, text: str) -> Optional[BankTemplate]:
        """Return the highest-scoring template for *text*, or None if no match."""
        best: Optional[BankTemplate] = None
        best_score = 0.0
        for tpl in self._templates:
            score = tpl.match_score(text)
            if score > best_score:
                best_score = score
                best = tpl
        return best if best_score > 0 else None

    def get_template(self, template_id: str) -> Optional[BankTemplate]:
        """Return a template by its stable YAML id."""
        return self._templates_by_id.get((template_id or "").strip())

    @property
    def cache_version(self) -> str:
        """Version fragment used to invalidate process-local OCR results."""
        return f"{self._revision}:{','.join(sorted(self._templates_by_id))}"

    @property
    def loaded_templates(self) -> list[str]:
        return [t.id for t in self._templates]


# Module-level singleton
template_registry = TemplateRegistry.get_instance()

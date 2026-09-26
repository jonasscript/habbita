import io
import unittest
from unittest.mock import patch

from PIL import Image

from src.config.settings import settings
from src.models.schemas import ExtractedPaymentData, PaymentType
from src.services.ocr_service import OCRService
from src.services.template_registry import BankTemplate, template_registry


GUAYAQUIL_INTERNAL_TRANSFER_TEXT = """© Banco
Guayaquil No.0002324971
$142.38
TRANSFERENCIA INTERNA OTRAS CTAS
4 Tu transferencia llegará de forma inmediata
Serrano Vera Anggy Paulina
Ahorros - 001XXX9677
Condominio El Alcazar
Banco Guayaquil Corriente - XXX0085
Comisión $0.00
Valor debitado $142.38"""

GUAYAQUIL_TRANSFER_WITH_CUSTOM_CONCEPT_TEXT = """© Banco.
Guayaquil No.0009362474
$288.04
cuota biess julio 2026
04/08/2026 A5/36724
4 Tu transferencia llegará de forma inmediata
Lozada Sanchez Melissa Andrea
Ahorros - 002XXX2646
Lozada Sanchez Melissa Andrea
Banco Guayaquil Ahorros - 001XXX3306
Comisión $0.00
Valor debitado $288.04"""

GUAYAQUIL_TRANSFER_WITH_MISSING_RECEIVER_TEXT = """05/08/2026.15:36:24
© Banco.
Guayaquil No.0009362474
$288.04
cuota biess julio 2026
04/08/2026 A5/36724
4 Tu transferencia llegará de forma inmediata
Lozada Sanchez Melissa Andrea
Ahorros - 002XXX2646
Banco Guayaquil Ahorros - 001XXX3306
Comisión $0.00
Valor debitado $288.04"""

GUAYAQUIL_OTHER_INSTITUTION_TEXT = """Banco Guayaquil No.0000705838
$333.11
TRANSFERENCIA A OTRAS INSTITUCIONES
FINANCIERAS
03/06/2026 13:30:34
Tu transferencia llegará de forma inmediata
Macias Lopez Sergio Jonathan
Ahorros - 004XXX4417
Condominio El Alcazar
Banco Bolivariano Corriente - 184XXX0356
Comisión $0.41
Valor debitado $333.52"""

GUAYAQUIL_IMMEDIATE_PAYMENT_TEXT = """Banco Guayaquil
17/09/2026 23:03
$19.11
Monto enviado
Pago inmediato
De Macias Lopez Sergio Jona...
ML
AHO • • •4417
Para Riocargo Express
RE
CTE •••6758
BANCO PICHINCHA
Motivo
TRANSFERENCIA A OTRAS INSTITUCIONES
FINANCIERAS
ID de transacción 0000997154"""

GUAYAQUIL_IMMEDIATE_PAYMENT_WITH_ICON_NOISE_TEXT = """O Eu 31/08/2026 16:23
$187.68
Monto enviado
% Pago inmediato
E De Lozada Sanchez Melissa A...
O AHO--+-2646
Para Condominio El Alcazar
O CE. CTE---0356
BANCO BOLIVARIANO
Motivo
Alicuota agosto 6A
ID de transacción 0000996779"""

GUAYAQUIL_IMMEDIATE_PAYMENT_WITH_INITIALS_NOISE_TEXT = """O a ui 17/09/2026 23:03
$19.11
Monto enviado
4 Pago inmediato
IM De Macias Lopez Sergio Jona...
(O AHO + + -4417
Para Riocargo Express
O RE_ CTE---6758
BANCO PICHINCHA
Motivo
TRANSFERENCIA A OTRAS INSTITUCIONES
FINANCIERAS
ID de transacción 0000997154"""

BOLIVARIANO_MOBILE_TRANSFER_TEXT = """Banco Bolivariano
Transferencia realizada
$50.00
Para
Asociacion De Propietarios De La Ur
Corriente *546 - Banco Pichincha
De
Ing. Luis Fdo. Ceballos O.
Corriente *350 - Banco Bolivariano
Motivo Alicuota mes de Sept 2026
Servicios financieros $0.41
Fecha 14 sept. 2026 - 19:19
Comprobante 8158539
La transferencia se realizará de inmediato."""

INTERNACIONAL_MOBILE_TRANSFER_TEXT = """BANCO INTERNACIONAL
Transferencia Exitosa
Detalle
Monto $100.00
Fecha y Hora 14/09/2026 10:15:41
No. de comprobante 68687132
Origen
Nombre
VANESSA VEGA
Número de Cuenta
00XXXX00
Beneficiario
Nombre
ASOCIACION DE PROPIETARIOS
Institución Financiera
B. DEL PICHINCHA
Número de Cuenta
210XXXX546
Descripción
ALICUOTAS AGOSTO Y SEPT"""

PRODUBANCO_MOBILE_TRANSFER_TEXT = """Produbanco
Grupo Promerica
Transferencia exitosa
$50.00
Alicuota Prov Dep F16
Lunes 14 Sep. 2026 - 09:58 am
Interbancaria En Línea
Comprobante Nro. 725558020900
Para: Asociacion De Propietarios De La
Urbaniz
Banco Pichincha
Corriente Nro. 2••••••546
De: Maria Belen Dueñas
Cuenta Digital Nro. 2••••••638"""

PRODUBANCO_MOBILE_TRANSFER_WITH_DEGRADED_ORIGIN_TEXT = """Produbanco YA
Transferencia exitosa
$50.00
Alicuota Prov Dep F16
Lunes 14 Sep. 2026 - 09:58 am
Interbancaria En Línea
Comprobante Nro. 725558020900
Para: Asociacion De Propietarios De La
Urbaniz
Banco Pichincha
Corriente Nro. 2000009546
De: Maria Belen Dueñas
Cuenta Digital Nro. 2ee"""

PICHINCHA_COMPACT_TRANSFER_TEXT = """BANCO PICHINCHA
¡Transferencia exitosa!
$185.08
A Condominio El Alcazar
E103 de junio de 2026
De Chavez Espinosa Katya Leonor
Cuenta destino “0356
Banco destino Banco Bolivariano
Cuenta origen * 5304
N'decomprobante 200454
Costo detransacción $0.36"""

PACIFICO_WRAPPED_NAMES_TEXT = """BdP Banca Virtual
Banca Virtual: has recibido dinero
Desde la cuenta: 96X74
Perteneciente a: Roura Game Natacha
Leonor
Para la cuenta: 18XXXXXX56
Perteneciente a: CONDOMINIO EL
ALCAZAR
Banco de destino: BANCO BOLIVARIANO
Valor que recibiste: $90.08
Número de comprobante:
19122026060209372702
Fecha y hora: 02-06-2026 a las 09:37."""

JEP_TRANSFER_TEXT = """JEP Móvil
COMPROBANTE DE TRANSFERENCIA
No.JM2026MAY00218499634
Monto: $172.97
Costo de transacción: $0.41
Valor debitado: $173.38
Fecha: 07/05/2026 13:11:40
Cuenta de origen:
Nombre: SALAMEA CORDERO OLGA DE LA NUBE
Número de cuenta: 4060XXXX6104
Cuenta destino:
Nombre: CONDOMINIO EL ALCAZAR
Número de cuenta: XXXXXX0356"""


def _payment_result() -> ExtractedPaymentData:
    return ExtractedPaymentData(
        raw_text="Monto 50.00",
        payment_type=PaymentType.TRANSFER,
        amount="50.00",
        currency="USD",
        date="25/09/2026",
        reference_number="123456789",
        origin_account="001XXX0001",
        destination_account="001XXX0002",
        bank="Banco Guayaquil",
        sender_name="Persona Origen",
        receiver_name="Persona Destino",
        confidence_score=0.91,
        matched_template="banco_guayaquil_transferencia_tarjeta",
    )


class OCRResultCacheTests(unittest.TestCase):
    def test_identical_image_uses_cached_extraction(self):
        service = OCRService()
        process_result = ("Monto 50.00", 0.91, [], (100, 100))

        with (
            patch.object(settings, "OCR_CACHE_MAX_ENTRIES", 2),
            patch.object(settings, "OCR_CACHE_TTL_SECONDS", 60),
            patch.object(service, "process_image", return_value=process_result) as process,
            patch.object(service, "extract_payment_data", return_value=_payment_result()) as extract,
        ):
            first, first_hit, _ = service.scan_payment_receipt(b"same-image")
            second, second_hit, _ = service.scan_payment_receipt(b"same-image")

        self.assertFalse(first_hit)
        self.assertTrue(second_hit)
        self.assertEqual(first, second)
        self.assertIsNot(first, second)
        process.assert_called_once()
        extract.assert_called_once()

    def test_unknown_template_is_rejected_before_ocr(self):
        service = OCRService()
        with self.assertRaisesRegex(ValueError, "Unknown OCR template"):
            service.scan_payment_receipt(b"image", template_id="does_not_exist")

    def test_different_image_bytes_do_not_share_cached_result(self):
        service = OCRService()
        process_result = ("Monto 50.00", 0.91, [], (100, 100))

        with (
            patch.object(settings, "OCR_CACHE_MAX_ENTRIES", 2),
            patch.object(settings, "OCR_CACHE_TTL_SECONDS", 60),
            patch.object(service, "process_image", return_value=process_result) as process,
            patch.object(service, "extract_payment_data", return_value=_payment_result()),
        ):
            _, first_hit, _ = service.scan_payment_receipt(b"first-image")
            _, second_hit, _ = service.scan_payment_receipt(b"second-image")

        self.assertFalse(first_hit)
        self.assertFalse(second_hit)
        self.assertEqual(process.call_count, 2)

    def test_incomplete_template_result_is_not_cached(self):
        service = OCRService()
        incomplete = _payment_result().model_copy(update={"date": None})
        process_result = ("Monto 50.00", 0.91, [], (100, 100))

        with (
            patch.object(settings, "OCR_CACHE_MAX_ENTRIES", 2),
            patch.object(settings, "OCR_CACHE_TTL_SECONDS", 60),
            patch.object(service, "process_image", return_value=process_result) as process,
            patch.object(service, "extract_payment_data", return_value=incomplete),
        ):
            _, first_hit, _ = service.scan_payment_receipt(b"same-image")
            _, second_hit, _ = service.scan_payment_receipt(b"same-image")

        self.assertFalse(first_hit)
        self.assertFalse(second_hit)
        self.assertEqual(process.call_count, 2)

    def test_bypass_cache_forces_a_new_extraction(self):
        service = OCRService()
        process_result = ("Monto 50.00", 0.91, [], (100, 100))

        with (
            patch.object(settings, "OCR_CACHE_MAX_ENTRIES", 2),
            patch.object(settings, "OCR_CACHE_TTL_SECONDS", 60),
            patch.object(service, "process_image", return_value=process_result) as process,
            patch.object(service, "extract_payment_data", return_value=_payment_result()),
        ):
            service.scan_payment_receipt(b"same-image")
            _, cache_hit, _ = service.scan_payment_receipt(
                b"same-image",
                bypass_cache=True,
            )

        self.assertFalse(cache_hit)
        self.assertEqual(process.call_count, 2)

    def test_incomplete_fast_result_falls_back_to_generic_ocr(self):
        service = OCRService()
        template = BankTemplate({
            "id": "fast_template",
            "name": "Fast",
            "identify": {"required": ["fast"]},
            "ocr": {
                "language": "spa",
                "required_fields": ["amount"],
                "min_confidence": 0.5,
            },
        })
        incomplete = _payment_result().model_copy(update={"amount": None})
        complete = _payment_result()

        with (
            patch.object(settings, "OCR_CACHE_MAX_ENTRIES", 0),
            patch.object(template_registry, "get_template", return_value=template),
            patch.object(
                service,
                "_process_template_image",
                return_value=("fast", 0.9, [], (100, 100)),
            ),
            patch.object(
                service,
                "process_image",
                return_value=("complete", 0.9, [], (100, 100)),
            ) as generic_process,
            patch.object(
                service,
                "extract_payment_data",
                side_effect=[incomplete, complete],
            ),
        ):
            result, cache_hit, fast_path = service.scan_payment_receipt(
                b"image",
                template_id="fast_template",
            )

        self.assertEqual(result.amount, "50.00")
        self.assertFalse(cache_hit)
        self.assertFalse(fast_path)
        generic_process.assert_called_once()

    def test_incorrect_non_fast_template_hint_does_not_force_extraction(self):
        service = OCRService()
        process_result = (
            GUAYAQUIL_INTERNAL_TRANSFER_TEXT,
            0.8811,
            [],
            (782, 1280),
        )

        with (
            patch.object(settings, "OCR_CACHE_MAX_ENTRIES", 0),
            patch.object(service, "process_image", return_value=process_result),
        ):
            result, _, _ = service.scan_payment_receipt(
                b"image",
                template_id="banco_guayaquil_deposito",
            )

        self.assertEqual(
            result.matched_template,
            "banco_guayaquil_transferencia_tarjeta",
        )
        self.assertEqual(result.payment_type, PaymentType.TRANSFER)


class TemplateOCRSettingsTests(unittest.TestCase):
    def test_template_parses_valid_fast_ocr_settings(self):
        template = BankTemplate({
            "id": "test_template",
            "name": "Test",
            "identify": {"required": ["test"]},
            "ocr": {
                "language": "spa",
                "psm": 6,
                "max_dimension": 900,
                "content_region": [0.1, 0.2, 0.9, 0.8],
                "required_fields": ["amount", "date"],
                "min_confidence": 0.7,
            },
        })

        self.assertTrue(template.supports_fast_ocr)
        self.assertEqual(template.ocr_psm, 6)
        self.assertEqual(template.ocr_max_dimension, 900)
        self.assertEqual(template.ocr_region, (0.1, 0.2, 0.9, 0.8))
        self.assertEqual(template.ocr_required_fields, ["amount", "date"])

    def test_template_parses_ordered_field_region_fallbacks(self):
        template = BankTemplate({
            "id": "region_template",
            "name": "Region",
            "identify": {"required": ["region"]},
            "ocr": {
                "field_regions": {
                    "origin_account": {
                        "region": [0.4, 0.7, 0.8, 0.9],
                        "regions": [
                            [0.2, 0.6, 0.9, 0.95],
                            [2, 0, 3, 1],
                        ],
                    },
                },
            },
        })

        spec = template.ocr_field_regions["origin_account"]
        self.assertEqual(
            spec["regions"],
            [
                (0.4, 0.7, 0.8, 0.9),
                (0.2, 0.6, 0.9, 0.95),
            ],
        )

    def test_template_parses_ordered_field_psm_fallbacks(self):
        template = BankTemplate({
            "id": "psm_template",
            "name": "PSM",
            "identify": {"required": ["psm"]},
            "ocr": {
                "field_regions": {
                    "origin_account": {
                        "region": [0.4, 0.7, 0.8, 0.9],
                        "psm": 7,
                        "psms": [6, 11, 7, 99],
                    },
                },
            },
        })

        self.assertEqual(
            template.ocr_field_regions["origin_account"]["psms"],
            [7, 6, 11],
        )

    def test_registry_exposes_templates_by_id(self):
        template = template_registry.get_template("jep_transferencia")
        self.assertIsNotNone(template)
        self.assertEqual(template.id, "jep_transferencia")

    def test_guayaquil_internal_transfer_maps_structured_fields(self):
        data = OCRService().extract_payment_data(
            GUAYAQUIL_INTERNAL_TRANSFER_TEXT,
            0.8811,
        )

        self.assertEqual(
            data.matched_template,
            "banco_guayaquil_transferencia_tarjeta",
        )
        self.assertEqual(data.payment_type, PaymentType.TRANSFER)
        self.assertEqual(data.amount, "142.38")
        self.assertEqual(data.currency, "USD")
        self.assertEqual(data.reference_number, "0002324971")
        self.assertEqual(data.origin_account, "001XXX9677")
        self.assertEqual(data.destination_account, "XXX0085")
        self.assertEqual(data.bank, "Banco Guayaquil")
        self.assertEqual(data.sender_name, "Serrano Vera Anggy Paulina")
        self.assertEqual(data.receiver_name, "Condominio El Alcazar")

    def test_guayaquil_card_matches_when_concept_is_arbitrary(self):
        data = OCRService().extract_payment_data(
            GUAYAQUIL_TRANSFER_WITH_CUSTOM_CONCEPT_TEXT,
            0.8626,
        )

        self.assertEqual(
            data.matched_template,
            "banco_guayaquil_transferencia_tarjeta",
        )
        self.assertEqual(data.amount, "288.04")
        self.assertEqual(data.currency, "USD")
        self.assertEqual(data.reference_number, "0009362474")
        self.assertEqual(data.origin_account, "002XXX2646")
        self.assertEqual(data.destination_account, "001XXX3306")
        self.assertEqual(data.bank, "Banco Guayaquil")
        self.assertEqual(data.sender_name, "Lozada Sanchez Melissa Andrea")
        self.assertEqual(data.receiver_name, "Lozada Sanchez Melissa Andrea")

    def test_guayaquil_card_prefers_date_from_focused_retry(self):
        image_buffer = io.BytesIO()
        Image.new("RGB", (100, 160), "white").save(image_buffer, format="PNG")
        focused_text = "$288.04\n05/08/2026.15:36:24"
        service = OCRService()

        with patch.object(
            service,
            "_run_tesseract",
            side_effect=[
                (
                    GUAYAQUIL_TRANSFER_WITH_CUSTOM_CONCEPT_TEXT,
                    0.8626,
                    [],
                    (100, 160),
                    20,
                ),
                (focused_text, 0.91, [], (94, 43), 3),
            ],
        ) as run_tesseract:
            raw_text, confidence, blocks, dimensions = service.process_image(
                image_buffer.getvalue(),
                allow_rotation=False,
            )

        data = service.extract_payment_data(raw_text, confidence, blocks, dimensions)
        self.assertEqual(data.date, "05/08/2026")
        self.assertTrue(raw_text.startswith(focused_text))
        self.assertEqual(run_tesseract.call_count, 2)

    def test_guayaquil_card_retries_low_contrast_date_with_channel_variant(self):
        image_buffer = io.BytesIO()
        Image.new("RGB", (100, 160), (210, 0, 100)).save(
            image_buffer,
            format="PNG",
        )
        service = OCRService()

        with patch.object(
            service,
            "_run_tesseract",
            side_effect=[
                (
                    GUAYAQUIL_INTERNAL_TRANSFER_TEXT,
                    0.8811,
                    [],
                    (100, 160),
                    20,
                ),
                ("", 0.0, [], (252, 50), 0),
                ("23/06/2026 08:32:49", 0.89, [], (252, 50), 2),
            ],
        ) as run_tesseract:
            raw_text, confidence, blocks, dimensions = service.process_image(
                image_buffer.getvalue(),
                allow_rotation=False,
            )

        data = service.extract_payment_data(raw_text, confidence, blocks, dimensions)
        self.assertEqual(data.date, "23/06/2026")
        self.assertTrue(raw_text.startswith("23/06/2026 08:32:49"))
        self.assertEqual(run_tesseract.call_count, 3)

    def test_guayaquil_card_recovers_receiver_from_destination_region(self):
        image_buffer = io.BytesIO()
        Image.new("RGB", (100, 160), "white").save(image_buffer, format="PNG")
        service = OCRService()

        with patch.object(
            service,
            "_run_tesseract",
            side_effect=[
                (
                    GUAYAQUIL_TRANSFER_WITH_MISSING_RECEIVER_TEXT,
                    0.8626,
                    [],
                    (100, 160),
                    20,
                ),
                ("05/08/2026 15:36:24", 0.90, [], (84, 43), 2),
                (
                    "Lozada Sanchez Melissa Andrea\n"
                    "Banco Guayaquil Ahorros - 001XXX3306",
                    0.91,
                    [],
                    (86, 35),
                    7,
                ),
            ],
        ) as run_tesseract:
            raw_text, confidence, blocks, dimensions = service.process_image(
                image_buffer.getvalue(),
                allow_rotation=False,
            )

        data = service.extract_payment_data(raw_text, confidence, blocks, dimensions)
        self.assertEqual(data.date, "05/08/2026")
        self.assertEqual(data.receiver_name, "Lozada Sanchez Melissa Andrea")
        self.assertEqual(run_tesseract.call_count, 3)

    def test_guayaquil_receiver_does_not_capture_focused_date_as_name(self):
        text = """Condominio El Alcazar
Banco Bolivariano Corriente - 184XXX0356
03/06/202613:30:34
Banco Guayaquil No.0000705838
$333.11
Tu transferencia llegará de forma inmediata
Macias Lopez Sergio Jonathan
Ahorros - 004XXX4417
Banco Bolivariano Corriente - 184XXX0356
Comisión $0.41
Valor debitado $333.52"""

        template = template_registry.get_template(
            "banco_guayaquil_transferencia_tarjeta"
        )
        self.assertEqual(
            template.extract_field("receiver_name", text),
            "Condominio El Alcazar",
        )

    def test_previous_guayaquil_template_id_remains_an_alias(self):
        template = template_registry.get_template(
            "banco_guayaquil_transferencia_interna_otras_cuentas"
        )
        self.assertIsNotNone(template)
        self.assertEqual(template.id, "banco_guayaquil_transferencia_tarjeta")

    def test_specific_guayaquil_institution_template_keeps_priority(self):
        data = OCRService().extract_payment_data(
            GUAYAQUIL_OTHER_INSTITUTION_TEXT,
            0.90,
        )
        self.assertEqual(
            data.matched_template,
            "banco_guayaquil_transferencia_instituciones",
        )
        self.assertEqual(data.destination_account, "184XXX0356")

    def test_guayaquil_immediate_payment_maps_structured_fields(self):
        data = OCRService().extract_payment_data(
            GUAYAQUIL_IMMEDIATE_PAYMENT_TEXT,
            0.92,
        )

        self.assertEqual(
            data.matched_template,
            "banco_guayaquil_pago_inmediato",
        )
        self.assertEqual(data.payment_type, PaymentType.TRANSFER)
        self.assertEqual(data.amount, "19.11")
        self.assertEqual(data.currency, "USD")
        self.assertEqual(data.date, "17/09/2026")
        self.assertEqual(data.reference_number, "0000997154")
        self.assertEqual(data.origin_account, "4417")
        self.assertEqual(data.destination_account, "6758")
        self.assertEqual(data.bank, "Banco Guayaquil")
        self.assertEqual(data.sender_name, "Macias Lopez Sergio Jona...")
        self.assertEqual(data.receiver_name, "Riocargo Express")

    def test_guayaquil_immediate_payment_does_not_match_legacy_templates(self):
        matched = template_registry.find_best_template(
            GUAYAQUIL_IMMEDIATE_PAYMENT_TEXT
        )
        self.assertIsNotNone(matched)
        self.assertEqual(matched.id, "banco_guayaquil_pago_inmediato")

    def test_guayaquil_immediate_payment_recovers_faint_transaction_id(self):
        image_buffer = io.BytesIO()
        Image.new("RGB", (100, 160), "white").save(image_buffer, format="PNG")
        without_reference = GUAYAQUIL_IMMEDIATE_PAYMENT_TEXT.replace(
            "\nID de transacción 0000997154",
            "",
        )
        service = OCRService()

        with patch.object(
            service,
            "_run_tesseract",
            side_effect=[
                (without_reference, 0.90, [], (100, 160), 30),
                (
                    "ID de transacción 0000997154",
                    0.91,
                    [],
                    (88, 29),
                    4,
                ),
            ],
        ) as run_tesseract:
            raw_text, confidence, blocks, dimensions = service.process_image(
                image_buffer.getvalue(),
                allow_rotation=False,
            )

        data = service.extract_payment_data(raw_text, confidence, blocks, dimensions)
        self.assertEqual(data.matched_template, "banco_guayaquil_pago_inmediato")
        self.assertEqual(data.reference_number, "0000997154")
        self.assertEqual(run_tesseract.call_count, 2)

    def test_guayaquil_immediate_payment_accepts_icon_before_sender_label(self):
        data = OCRService().extract_payment_data(
            GUAYAQUIL_IMMEDIATE_PAYMENT_WITH_ICON_NOISE_TEXT,
            0.8754,
        )

        self.assertEqual(data.matched_template, "banco_guayaquil_pago_inmediato")
        self.assertEqual(data.sender_name, "Lozada Sanchez Melissa A...")
        self.assertEqual(data.receiver_name, "Condominio El Alcazar")
        self.assertEqual(data.reference_number, "0000996779")

    def test_guayaquil_immediate_payment_accepts_initials_before_sender_label(self):
        data = OCRService().extract_payment_data(
            GUAYAQUIL_IMMEDIATE_PAYMENT_WITH_INITIALS_NOISE_TEXT,
            0.8193,
        )

        self.assertEqual(data.matched_template, "banco_guayaquil_pago_inmediato")
        self.assertEqual(data.sender_name, "Macias Lopez Sergio Jona...")
        self.assertEqual(data.receiver_name, "Riocargo Express")
        self.assertEqual(data.reference_number, "0000997154")

    def test_bolivariano_mobile_transfer_maps_structured_fields(self):
        data = OCRService().extract_payment_data(
            BOLIVARIANO_MOBILE_TRANSFER_TEXT,
            0.91,
        )

        self.assertEqual(data.matched_template, "banco_bolivariano_transferencia_movil")
        self.assertEqual(data.payment_type, PaymentType.TRANSFER)
        self.assertEqual(data.amount, "50.00")
        self.assertEqual(data.currency, "USD")
        self.assertEqual(data.date, "14 sept. 2026")
        self.assertEqual(data.reference_number, "8158539")
        self.assertEqual(data.origin_account, "350")
        self.assertEqual(data.destination_account, "546")
        self.assertEqual(data.bank, "Banco Bolivariano")
        self.assertEqual(data.sender_name, "Ing. Luis Fdo. Ceballos O.")
        self.assertEqual(data.receiver_name, "Asociacion De Propietarios De La Ur")

    def test_internacional_mobile_transfer_maps_structured_fields(self):
        data = OCRService().extract_payment_data(
            INTERNACIONAL_MOBILE_TRANSFER_TEXT,
            0.92,
        )

        self.assertEqual(data.matched_template, "banco_internacional_transferencia_movil")
        self.assertEqual(data.payment_type, PaymentType.TRANSFER)
        self.assertEqual(data.amount, "100.00")
        self.assertEqual(data.currency, "USD")
        self.assertEqual(data.date, "14/09/2026")
        self.assertEqual(data.reference_number, "68687132")
        self.assertEqual(data.origin_account, "00XXXX00")
        self.assertEqual(data.destination_account, "210XXXX546")
        self.assertEqual(data.bank, "Banco Internacional")
        self.assertEqual(data.sender_name, "VANESSA VEGA")
        self.assertEqual(data.receiver_name, "ASOCIACION DE PROPIETARIOS")

    def test_produbanco_mobile_transfer_maps_structured_fields(self):
        data = OCRService().extract_payment_data(
            PRODUBANCO_MOBILE_TRANSFER_TEXT,
            0.90,
        )

        self.assertEqual(data.matched_template, "produbanco_transferencia_movil")
        self.assertEqual(data.payment_type, PaymentType.TRANSFER)
        self.assertEqual(data.amount, "50.00")
        self.assertEqual(data.currency, "USD")
        self.assertEqual(data.date, "14 Sep. 2026")
        self.assertEqual(data.reference_number, "725558020900")
        self.assertEqual(data.origin_account, "638")
        self.assertEqual(data.destination_account, "546")
        self.assertEqual(data.bank, "Produbanco")
        self.assertEqual(data.sender_name, "Maria Belen Dueñas")
        self.assertEqual(
            data.receiver_name,
            "Asociacion De Propietarios De La Urbaniz",
        )

    def test_produbanco_mobile_recovers_degraded_origin_account_from_region(self):
        image_buffer = io.BytesIO()
        Image.new("RGB", (100, 160), "white").save(image_buffer, format="PNG")
        service = OCRService()

        with patch.object(
            service,
            "_run_tesseract",
            side_effect=[
                (
                    PRODUBANCO_MOBILE_TRANSFER_WITH_DEGRADED_ORIGIN_TEXT,
                    0.9264,
                    [],
                    (100, 160),
                    30,
                ),
                ("2 638", 0.95, [], (52, 14), 2),
            ],
        ) as run_tesseract:
            raw_text, confidence, blocks, dimensions = service.process_image(
                image_buffer.getvalue(),
                allow_rotation=False,
            )

        data = service.extract_payment_data(raw_text, confidence, blocks, dimensions)
        self.assertEqual(data.matched_template, "produbanco_transferencia_movil")
        self.assertEqual(data.origin_account, "638")
        self.assertEqual(data.destination_account, "9546")
        self.assertEqual(run_tesseract.call_count, 2)

    def test_mobile_transfer_templates_are_loaded_from_subdirectory(self):
        expected = {
            "banco_bolivariano_transferencia_movil",
            "banco_internacional_transferencia_movil",
            "produbanco_transferencia_movil",
        }
        self.assertTrue(expected.issubset(set(template_registry.loaded_templates)))

    def test_template_matching_tolerates_missing_accents(self):
        template = template_registry.get_template(
            "banco_guayaquil_transferencia_tarjeta"
        )
        text = (
            "Tu transferencia llegara de forma inmediata\n"
            "Comision $0.00\nValor debitado $10.00"
        )
        self.assertGreater(template.match_score(text), 0)

    def test_guayaquil_internal_transfer_enables_targeted_date_retry(self):
        self.assertTrue(
            OCRService._is_guayaquil_transfer_card(
                GUAYAQUIL_INTERNAL_TRANSFER_TEXT
            )
        )

    def test_generic_bank_detection_accepts_line_break_in_name(self):
        self.assertEqual(
            OCRService()._extract_bank("© Banco\nGuayaquil"),
            "Banco Guayaquil",
        )

    def test_pichincha_compact_receipt_extracts_visible_account_digits(self):
        data = OCRService().extract_payment_data(
            PICHINCHA_COMPACT_TRANSFER_TEXT,
            0.89,
        )

        self.assertEqual(data.matched_template, "banco_pichincha_transferencia")
        self.assertEqual(data.origin_account, "5304")
        self.assertEqual(data.destination_account, "0356")

    def test_wrapped_party_names_are_returned_on_one_line(self):
        data = OCRService().extract_payment_data(
            PACIFICO_WRAPPED_NAMES_TEXT,
            0.86,
        )

        self.assertEqual(data.matched_template, "banco_pacifico_abono_recibido")
        self.assertEqual(data.sender_name, "Roura Game Natacha Leonor")
        self.assertEqual(data.receiver_name, "CONDOMINIO EL ALCAZAR")

    def test_jep_credits_transfer_amount_without_bank_fee(self):
        data = OCRService().extract_payment_data(JEP_TRANSFER_TEXT, 0.94)

        self.assertEqual(data.matched_template, "jep_transferencia")
        self.assertEqual(data.amount, "172.97")
        self.assertEqual(data.date, "07/05/2026")
        self.assertEqual(data.reference_number, "JM2026MAY00218499634")
        self.assertEqual(data.origin_account, "4060XXXX6104")
        self.assertEqual(data.destination_account, "XXXXXX0356")


class RetryGuardTests(unittest.TestCase):
    def test_abbreviated_spanish_date_does_not_trigger_full_image_retry(self):
        self.assertFalse(
            OCRService._may_need_date_retry("Lunes 14 Sep. 2026 - 09:58 am")
        )

    def test_ocr_merge_preserves_repeated_names_from_same_receipt(self):
        merged = OCRService._merge_ocr_lines(
            "05/08/2026 15:36:24",
            "Lozada Sanchez Melissa Andrea\n"
            "Ahorros - 002XXX2646\n"
            "Lozada Sanchez Melissa Andrea",
        )

        self.assertEqual(merged.count("Lozada Sanchez Melissa Andrea"), 2)

    def test_written_spanish_date_does_not_trigger_full_image_retry(self):
        self.assertFalse(
            OCRService._may_need_date_retry("El 03 de junio de 2026")
        )

    def test_ocr_merged_el_prefix_does_not_trigger_retry(self):
        self.assertFalse(
            OCRService._may_need_date_retry("E103 de junio de 2026")
        )

    def test_missing_date_still_triggers_retry(self):
        self.assertTrue(OCRService._may_need_date_retry("Transferencia realizada"))

    def test_merged_spanish_month_is_normalised(self):
        self.assertEqual(
            OCRService._clean_date("03 dejunio de 2026"),
            "03 de junio de 2026",
        )


if __name__ == "__main__":
    unittest.main()

from datetime import date

import pytest

from sri_scraper.parsers import parse_access_key


def test_parse_access_key_extracts_known_segments():
    info = parse_access_key("1707202601099999999900120010020000001231234567817")

    assert info.issue_date == date(2026, 7, 17)
    assert info.document_code == "01"
    assert info.document_type == "Factura"
    assert info.issuer_ruc == "0999999999001"
    assert info.series == "001-002-000000123"


def test_parse_access_key_rejects_invalid_length():
    with pytest.raises(ValueError):
        parse_access_key("123")

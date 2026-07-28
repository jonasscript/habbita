from pathlib import Path

from sri_scraper.parsers import parse_partial_response, parse_received_documents


FIXTURE = Path(__file__).parent / "fixtures" / "partial_response.xml"


def test_parse_partial_response_extracts_view_state_and_total():
    partial = parse_partial_response(FIXTURE.read_text(encoding="utf-8"))

    assert partial.view_state == "-123:456"
    assert partial.total_records == 1
    assert "frmPrincipal:panelListaComprobantes" in partial.updates


def test_parse_received_documents_from_jsf_partial_response():
    documents = parse_received_documents(FIXTURE.read_text(encoding="utf-8"))

    assert len(documents) == 1
    document = documents[0]
    assert document.number == 1
    assert document.issuer_ruc == "0999999999001"
    assert document.issuer_name == "ACME ECUADOR S.A."
    assert document.document_type == "Factura"
    assert document.series == "001-002-000000123"
    assert document.access_key == "1707202601099999999900120010020000001231234567817"
    assert document.xml_available is True
    assert document.pdf_available is True
    assert document.xml_link_id == "frmPrincipal:tablaCompRecibidos:0:lnkXml"
    assert document.pdf_link_id == "frmPrincipal:tablaCompRecibidos:0:lnkPdf"

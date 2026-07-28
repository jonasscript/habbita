from dataclasses import dataclass
import re
import xml.etree.ElementTree as ET

from bs4 import BeautifulSoup

from sri_scraper.schemas import ReceivedDocument


@dataclass(frozen=True)
class JsfPartialResponse:
    updates: dict[str, str]
    view_state: str | None
    total_records: int | None


def parse_partial_response(xml_text: str) -> JsfPartialResponse:
    root = ET.fromstring(xml_text)
    updates: dict[str, str] = {}
    view_state: str | None = None

    for update in root.findall(".//update"):
        update_id = update.attrib.get("id", "")
        value = update.text or ""
        updates[update_id] = value
        if update_id == "javax.faces.ViewState":
            view_state = value.strip()

    total_records = None
    for extension in root.findall(".//extension"):
        if extension.attrib.get("type") == "args" and extension.text:
            match = re.search(r'"totalRecords"\s*:\s*(\d+)', extension.text)
            if match:
                total_records = int(match.group(1))

    return JsfPartialResponse(updates=updates, view_state=view_state, total_records=total_records)


def parse_received_documents(partial_or_html: str) -> list[ReceivedDocument]:
    html = _extract_received_documents_html(partial_or_html)
    soup = BeautifulSoup(html, "html.parser")
    tbody = soup.find("tbody", id=lambda value: bool(value and value.endswith(":tablaCompRecibidos_data")))
    if tbody is None:
        return []

    documents: list[ReceivedDocument] = []
    for row in tbody.find_all("tr", recursive=False):
        cells = row.find_all("td", recursive=False)
        if len(cells) < 11:
            continue

        issuer_ruc, issuer_name = _parse_issuer(_cell_text(cells[1]))
        document_type, series = _parse_type_and_series(_cell_text(cells[2]))
        access_key = _cell_text(cells[3])
        if not access_key:
            continue

        xml_link = cells[9].find("a", id=True)
        pdf_link = cells[10].find("a", id=True)

        documents.append(
            ReceivedDocument(
                number=_parse_int(_cell_text(cells[0])),
                issuer_ruc=issuer_ruc,
                issuer_name=issuer_name,
                document_type=document_type,
                series=series,
                access_key=access_key,
                authorization_date=_cell_text(cells[4]) or None,
                issue_date=_cell_text(cells[5]) or None,
                subtotal=_cell_text(cells[6]) or None,
                vat=_cell_text(cells[7]) or None,
                total=_cell_text(cells[8]) or None,
                xml_link_id=xml_link.get("id") if xml_link else None,
                pdf_link_id=pdf_link.get("id") if pdf_link else None,
                xml_available=xml_link is not None,
                pdf_available=pdf_link is not None,
            )
        )

    return documents


def _extract_received_documents_html(value: str) -> str:
    stripped = value.lstrip()
    if not stripped.startswith("<?xml") and not stripped.startswith("<partial-response"):
        return value

    partial = parse_partial_response(value)
    for update_id, html in partial.updates.items():
        if update_id.endswith(":panelListaComprobantes"):
            return html
    return ""


def _cell_text(cell) -> str:
    return " ".join(cell.get_text(" ", strip=True).split())


def _parse_issuer(text: str) -> tuple[str | None, str | None]:
    match = re.match(r"^(\d{10,13})\s+(.+)$", text)
    if match:
        return match.group(1), match.group(2).strip()
    return None, text or None


def _parse_type_and_series(text: str) -> tuple[str | None, str | None]:
    match = re.match(r"^(.+?)\s+(\d{3}-\d{3}-\d{9})$", text)
    if match:
        return match.group(1).strip(), match.group(2)
    return text or None, None


def _parse_int(text: str) -> int | None:
    try:
        return int(text)
    except (TypeError, ValueError):
        return None

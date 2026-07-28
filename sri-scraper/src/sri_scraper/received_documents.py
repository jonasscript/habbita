from pathlib import Path
import html
import re

from fastapi import HTTPException, status
from playwright.async_api import Page, TimeoutError as PlaywrightTimeoutError

from sri_scraper.config import Settings
from sri_scraper.parsers import parse_access_key, parse_received_documents
from sri_scraper.schemas import DocumentDownloadRequest, DocumentSearchRequest, ReceivedDocument
from sri_scraper.sri_session import SriSessionManager
from sri_scraper.storage import DocumentStorage


DOCUMENT_TYPE_VALUES = {
    "1": "1",
    "factura": "1",
    "2": "2",
    "liquidacion": "2",
    "liquidación": "2",
    "liquidacion de compra": "2",
    "liquidación de compra": "2",
    "liquidacion de compra de bienes y prestacion de servicios": "2",
    "liquidación de compra de bienes y prestación de servicios": "2",
    "3": "3",
    "nota de credito": "3",
    "nota de crédito": "3",
    "notas de credito": "3",
    "notas de crédito": "3",
    "4": "4",
    "nota de debito": "4",
    "nota de débito": "4",
    "notas de debito": "4",
    "notas de débito": "4",
    "6": "6",
    "comprobante de retencion": "6",
    "comprobante de retención": "6",
}


class ReceivedDocumentsService:
    def __init__(self, settings: Settings):
        self.settings = settings
        self.session_manager = SriSessionManager(settings)
        self.storage = DocumentStorage(settings.download_dir)

    async def search(self, request: DocumentSearchRequest) -> list[ReceivedDocument]:
        recipient_id = request.recipient_id or self.settings.default_id
        if not recipient_id:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="recipient_id is required when SRI_DEFAULT_ID is not configured",
            )

        async with self.session_manager.authenticated_page() as page:
            await self._go_to_received_documents(page)
            await self._fill_search_form(page, recipient_id, request)
            return await self._submit_search(page)

    async def current(self) -> list[ReceivedDocument]:
        async with self.session_manager.authenticated_page() as page:
            if not await self.session_manager.has_received_documents_form(page):
                body = (await page.locator("body").inner_text(timeout=5000))[:500]
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=(
                        "The live Chromium page is not on the SRI received documents form. "
                        f"Current URL: {page.url}. Body: {body}"
                    ),
                )

            body = await page.locator("body").inner_text()
            captcha_message = self._extract_captcha_or_error_message(body)
            if captcha_message:
                raise HTTPException(status_code=409, detail=captcha_message)

            html_content = await page.locator("body").inner_html()
            return parse_received_documents(html_content)

    async def download(self, request: DocumentDownloadRequest) -> Path:
        info = parse_access_key(request.access_key)
        search_request = DocumentSearchRequest(
            recipient_id=request.recipient_id or self.settings.default_id,
            year=info.issue_date.year,
            month=info.issue_date.month,
            day=info.issue_date.day,
            document_type=request.document_type or info.document_type,
        )

        async with self.session_manager.authenticated_page() as page:
            await self._go_to_received_documents(page)
            await self._fill_search_form(page, search_request.recipient_id or "", search_request)
            await self._submit_search(page)
            row = await self._find_row_by_access_key(page, request.access_key)
            link_id = f"{row}:{'lnkXml' if request.format.value == 'xml' else 'lnkPdf'}"
            link = page.locator(f"a[id='{link_id}']")
            if await link.count() == 0:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail=f"{request.format.value.upper()} link was not found for access key",
                )

            async with page.expect_download() as download_info:
                await link.click()
            download = await download_info.value
            download_path = await download.path()
            if not download_path:
                raise HTTPException(status_code=502, detail="SRI download did not provide a local file")
            content = Path(download_path).read_bytes()
            content_type = "application/xml" if request.format.value == "xml" else "application/pdf"
            return self.storage.save(request.access_key, request.format.value, content, content_type)

    async def _go_to_received_documents(self, page: Page) -> None:
        if self.session_manager.has_live_session():
            if await self.session_manager.has_received_documents_form(page):
                return
            body = (await page.locator("body").inner_text(timeout=5000))[:500]
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=(
                    "Live Chromium session is active, but it is not on the SRI received documents form. "
                    "In the open Chromium window, navigate manually to Facturacion Electronica > "
                    f"Comprobantes electronicos recibidos, then retry search. Current URL: {page.url}. Body: {body}"
                ),
            )

        for _ in range(2):
            try:
                await page.goto(
                    self.settings.sri_received_url,
                    wait_until="commit",
                    timeout=self.settings.browser_timeout_ms,
                )
            except PlaywrightTimeoutError:
                pass
            await page.wait_for_timeout(3000)
            if self.session_manager.is_received_documents_url(page.url) and await self.session_manager.has_received_documents_form(page):
                return

        if not self.session_manager.is_received_documents_url(page.url):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail=f"SRI session is not authenticated for received documents. Current URL: {page.url}",
            )

    async def _fill_search_form(self, page: Page, recipient_id: str, request: DocumentSearchRequest) -> None:
        await self._choose_ruc_search(page)
        await self._fill_first_visible_input(page, recipient_id)
        await self._select_exact_value(page, "frmPrincipal:ano", str(request.year), "year")
        await self._select_exact_value(page, "frmPrincipal:mes", str(request.month), "month")
        await self._select_exact_value(page, "frmPrincipal:dia", str(request.day), "day")
        await self._select_exact_value(
            page,
            "frmPrincipal:cmbTipoComprobante",
            self._document_type_value(request.document_type),
            "document_type",
        )

    async def _choose_ruc_search(self, page: Page) -> None:
        radio = page.locator("input[id='frmPrincipal:opciones:0'], input[name='frmPrincipal:opciones'][value='ruc']").first
        if await radio.count() > 0:
            await radio.check(force=True)

    async def _fill_first_visible_input(self, page: Page, value: str) -> None:
        visible_inputs = page.locator(
            "form[id='frmPrincipal'] input[type='text']:visible,"
            "form[id='frmPrincipal'] input:not([type]):visible"
        )
        if await visible_inputs.count() == 0:
            visible_inputs = page.locator("input[type='text']:visible")
        count = await visible_inputs.count()
        if count == 0:
            raise HTTPException(status_code=500, detail="No visible input found in SRI search form")
        input_locator = visible_inputs.nth(0)
        result = await input_locator.evaluate(
            """
            (input, wanted) => {
                const current = input.value || '';
                if (current === wanted) {
                    return { ok: true, changed: false, disabled: input.disabled, value: current };
                }
                input.disabled = false;
                input.value = wanted;
                input.dispatchEvent(new Event('input', { bubbles: true }));
                input.dispatchEvent(new Event('change', { bubbles: true }));
                return { ok: true, changed: true, disabled: false, value: input.value };
            }
            """,
            value,
        )
        if not result.get("ok"):
            raise HTTPException(status_code=500, detail="Could not fill SRI recipient input")

    async def _search_form_selects(self, page: Page):
        form_selects = page.locator("form[id='frmPrincipal'] select")
        if await form_selects.count() >= 4:
            return form_selects

        visible_selects = page.locator("select:visible")
        if await visible_selects.count() >= 4:
            return visible_selects

        body = (await page.locator("body").inner_text())[:500]
        raise HTTPException(
            status_code=502,
            detail=f"SRI search form was not found. Current URL: {page.url}. Body: {body}",
        )

    async def _select_exact_value(self, page: Page, select_id: str, value: str, field_name: str) -> None:
        select = page.locator(f"select[id='{select_id}']")
        if await select.count() == 0:
            raise HTTPException(
                status_code=502,
                detail=f"SRI select was not found for {field_name}: {select_id}. Current URL: {page.url}",
            )

        result = await select.first.evaluate(
            """
            (select, wanted) => {
                const options = Array.from(select.options).map((option) => ({
                    text: (option.textContent || '').trim(),
                    value: option.value,
                }));
                const match = Array.from(select.options).find((option) => option.value === wanted);
                if (!match) {
                    return { ok: false, options };
                }
                select.value = match.value;
                select.dispatchEvent(new Event('input', { bubbles: true }));
                select.dispatchEvent(new Event('change', { bubbles: true }));
                return { ok: true, value: match.value, text: (match.textContent || '').trim(), options };
            }
            """,
            value,
        )
        if result.get("ok"):
            return

        options = ", ".join(
            f"{option.get('text')}[{option.get('value')}]" for option in result.get("options", [])[:40]
        )
        raise HTTPException(
            status_code=422,
            detail=f"SRI select option was not found for {field_name}: {value}. Available options: {options}",
        )

    async def _select_by_visible_text(self, select, label: str, field_name: str) -> None:
        result = await select.evaluate(
            """
            (select, wanted) => {
                const normalize = (value) => (value || '')
                    .normalize('NFD')
                    .replace(/[\\u0300-\\u036f]/g, '')
                    .replace(/\\s+/g, ' ')
                    .trim()
                    .toLowerCase();
                const wantedNorm = normalize(wanted);
                const options = Array.from(select.options).map((option) => ({
                    text: (option.textContent || '').trim(),
                    value: option.value,
                }));
                const match = Array.from(select.options).find((option) => (
                    normalize(option.textContent) === wantedNorm ||
                    normalize(option.value) === wantedNorm
                ));
                if (!match) {
                    return { ok: false, options };
                }
                select.value = match.value;
                select.dispatchEvent(new Event('input', { bubbles: true }));
                select.dispatchEvent(new Event('change', { bubbles: true }));
                return { ok: true, value: match.value, text: (match.textContent || '').trim(), options };
            }
            """,
            label,
        )
        if result.get("ok"):
            return

        options = ", ".join(
            f"{option.get('text')}[{option.get('value')}]" for option in result.get("options", [])[:20]
        )
        raise HTTPException(
            status_code=422,
            detail=f"SRI select option was not found for {field_name}: {label}. Available options: {options}",
        )

    def _document_type_value(self, document_type: str) -> str:
        normalized = " ".join(document_type.strip().lower().split())
        value = DOCUMENT_TYPE_VALUES.get(normalized)
        if value:
            return value
        accepted = "Factura, Liquidacion de compra, Nota de credito, Nota de debito, Comprobante de retencion"
        raise HTTPException(
            status_code=422,
            detail=f"Unsupported document_type: {document_type}. Accepted values: {accepted}",
        )

    async def _wait_for_results(self, page: Page) -> None:
        try:
            await page.wait_for_selector("tbody[id$='tablaCompRecibidos_data']", timeout=self.settings.browser_timeout_ms)
        except PlaywrightTimeoutError:
            body = await page.locator("body").inner_text()
            if "No existen datos" in body or "No se encontraron" in body:
                return
            raise HTTPException(status_code=502, detail="Timed out waiting for SRI search results")

    async def _submit_search(self, page: Page) -> list[ReceivedDocument]:
        captured_responses: list[str] = []

        async def capture_response(response) -> None:
            if not self._is_received_documents_post_response(response):
                return
            try:
                text = await response.text()
            except Exception:
                return
            if text:
                captured_responses.append(text)

        page.on("response", capture_response)
        try:
            await page.get_by_role("button", name="Consultar").click()
            await page.wait_for_timeout(6000)
        finally:
            page.remove_listener("response", capture_response)

        for response_text in reversed(captured_responses):
            captcha_message = self._extract_captcha_or_error_message(response_text)
            if captcha_message:
                raise HTTPException(status_code=409, detail=captcha_message)

            documents = parse_received_documents(response_text)
            if documents:
                return documents

            if "tablaCompRecibidos_data" in response_text or "panelListaComprobantes" in response_text:
                return []

        html = await page.locator("body").inner_html()
        documents = parse_received_documents(html)
        if documents:
            return documents

        body = await page.locator("body").inner_text()
        captcha_message = self._extract_captcha_or_error_message(body)
        if captcha_message:
            raise HTTPException(status_code=409, detail=captcha_message)

        raise HTTPException(
            status_code=502,
            detail=(
                "SRI search response did not include document results. "
                f"Captured POST responses: {len(captured_responses)}. Body: {body[:500]}"
            ),
        )

    def _is_received_documents_post_response(self, response) -> bool:
        return (
            response.request.method == "POST"
            and response.url.startswith(self.settings.sri_received_post_url)
        )

    def _extract_captcha_or_error_message(self, text: str) -> str | None:
        plain = html.unescape(text)
        plain = re.sub(r"<[^>]+>", " ", plain)
        plain = " ".join(plain.split())
        lowered = plain.lower()
        raw_lowered = text.lower()
        if (
            "captcha" in lowered
            or "recaptcha" in lowered
            or "captcha" in raw_lowered
            or "recaptcha" in raw_lowered
        ):
            return plain[:500]
        if "ui-messages-error" in raw_lowered or "ui-message-error" in raw_lowered:
            return plain[:500]
        if "error" in lowered and "sri" in lowered:
            return plain[:500]
        return None

    async def _find_row_by_access_key(self, page: Page, access_key: str) -> str:
        link = page.locator("a", has_text=access_key).first
        if await link.count() == 0:
            raise HTTPException(status_code=404, detail="Access key was not found in SRI results")
        link_id = await link.get_attribute("id")
        if not link_id:
            raise HTTPException(status_code=500, detail="Access key link has no id")
        return link_id.rsplit(":", 1)[0]

from contextlib import asynccontextmanager
from dataclasses import dataclass
import logging
import time
from urllib.parse import parse_qsl, urlencode, urlparse, urlunparse

from fastapi import HTTPException, status
from playwright.async_api import Browser, BrowserContext, Page, async_playwright

from sri_scraper.config import Settings
from sri_scraper.storage import StateStorage

logger = logging.getLogger("sri_scraper.sri")


@dataclass
class LiveSriBrowserSession:
    playwright: object
    browser: Browser
    context: BrowserContext
    page: Page


_live_session: LiveSriBrowserSession | None = None


class SriSessionManager:
    def __init__(self, settings: Settings):
        self.settings = settings
        self.state_storage = StateStorage(settings.storage_state_path, settings.state_encryption_key)
        self._saw_login_success = False

    async def run_assisted_login(self) -> bool:
        global _live_session

        await self.close_live_session()
        playwright = await async_playwright().start()
        browser = await playwright.chromium.launch(headless=False)
        try:
            context = await browser.new_context(accept_downloads=True)
            page = await context.new_page()
            self.attach_debug_logging(page)
            page.set_default_timeout(self.settings.browser_timeout_ms)
            await page.goto(self.settings.sri_home_url, wait_until="domcontentloaded")
            await self._wait_until_session_can_be_saved(page)
            await page.wait_for_timeout(1500)
            await context.storage_state(path=str(self.settings.storage_state_path))
            self.state_storage.save_from_playwright_file(self.settings.storage_state_path)
            _live_session = LiveSriBrowserSession(
                playwright=playwright,
                browser=browser,
                context=context,
                page=page,
            )
            return True
        except Exception:
            try:
                if browser.is_connected():
                    await browser.close()
            finally:
                await playwright.stop()
            raise

    async def has_valid_session(self) -> bool:
        if self.has_live_session():
            page = self.live_page()
            if page and await self._is_received_documents_page(page):
                return True

        if not self.state_storage.exists():
            return False
        async with self.authenticated_page() as page:
            await page.goto(self.settings.sri_received_url, wait_until="domcontentloaded")
            return await self._is_received_documents_page(page)

    @asynccontextmanager
    async def authenticated_page(self):
        live_page = self.live_page()
        if live_page:
            live_page.set_default_timeout(self.settings.browser_timeout_ms)
            yield live_page
            return

        state_path = self.state_storage.read_for_playwright()
        if not state_path:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="No SRI browser session found. Run assisted login first.",
            )

        async with async_playwright() as playwright:
            browser: Browser = await playwright.chromium.launch(headless=self.settings.headless)
            try:
                context: BrowserContext = await browser.new_context(
                    storage_state=state_path,
                    accept_downloads=True,
                )
                page = await context.new_page()
                self.attach_debug_logging(page)
                page.set_default_timeout(self.settings.browser_timeout_ms)
                yield page
            finally:
                try:
                    if browser.is_connected():
                        await browser.close()
                except Exception:
                    pass

    def has_live_session(self) -> bool:
        session = _live_session
        return bool(
            session
            and session.browser.is_connected()
            and not session.page.is_closed()
        )

    def live_page(self) -> Page | None:
        if not self.has_live_session():
            return None
        return _live_session.page if _live_session else None

    async def close_live_session(self) -> None:
        global _live_session

        session = _live_session
        _live_session = None
        if not session:
            return

        try:
            if session.browser.is_connected():
                await session.browser.close()
        except Exception:
            pass
        try:
            await session.playwright.stop()
        except Exception:
            pass

    async def _wait_until_authenticated(self, page: Page) -> None:
        while True:
            if page.is_closed():
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Browser was closed before SRI login could be saved.",
                )

            url = page.url
            if self._looks_authenticated_url(url):
                return

            body = await self._safe_body_text(page)
            if self._looks_authenticated_body(body):
                return

            await page.wait_for_timeout(1000)

    async def _wait_until_received_documents_ready(self, page: Page) -> None:
        last_target_attempt = 0.0
        started_at = time.monotonic()
        while True:
            if page.is_closed():
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Browser was closed before SRI received documents session could be saved.",
                )

            if self.is_received_documents_url(page.url) and await self.has_received_documents_form(page):
                return

            elapsed = time.monotonic()
            if elapsed - started_at > self.settings.assisted_login_timeout_seconds:
                raise HTTPException(
                    status_code=status.HTTP_408_REQUEST_TIMEOUT,
                    detail=(
                        "Timed out waiting for SRI received documents form. "
                        "Complete login and navigate to 'Comprobantes electronicos recibidos' before retrying."
                    ),
                )

            is_auth_page = self.is_auth_url(page.url)
            should_retry_target = not is_auth_page and elapsed - last_target_attempt > 3.0
            if should_retry_target:
                last_target_attempt = elapsed
                try:
                    await page.goto(
                        self.settings.sri_received_url,
                        wait_until="commit",
                        timeout=self.settings.browser_timeout_ms,
                    )
                except Exception:
                    pass

            await page.wait_for_timeout(1000)

    async def _wait_until_session_can_be_saved(self, page: Page) -> None:
        started_at = time.monotonic()
        while True:
            if page.is_closed():
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Browser was closed before SRI login session could be saved.",
                )

            if self._saw_login_success:
                return

            url = page.url
            if self.is_received_documents_url(url) and await self.has_received_documents_form(page):
                return

            if self.is_authenticated_profile_url(url):
                return

            body = await self._safe_body_text(page)
            if self._looks_authenticated_body(body) and not self.is_auth_url(url):
                return

            if time.monotonic() - started_at > self.settings.assisted_login_timeout_seconds:
                raise HTTPException(
                    status_code=status.HTTP_408_REQUEST_TIMEOUT,
                    detail=(
                        "Timed out waiting for a successful SRI login. "
                        "Complete the login in Chromium before retrying."
                    ),
                )

            await page.wait_for_timeout(1000)

    async def _is_received_documents_page(self, page: Page) -> bool:
        if not self.is_received_documents_url(page.url):
            return False
        body = (await page.locator("body").inner_text()).lower()
        return "comprobantes" in body and "recibidos" in body

    def _looks_authenticated_url(self, url: str) -> bool:
        return (
            self.is_received_documents_url(url)
            or "/sri-en-linea/contribuyente/perfil" in url
        )

    def _looks_authenticated_body(self, body: str) -> bool:
        text = body.lower()
        has_received_page = "comprobantes" in text and "recibidos" in text
        has_profile_page = "perfil" in text and ("contribuyente" in text or "ruc" in text)
        has_portal_menu = "facturación electrónica" in text or "facturacion electronica" in text
        return has_received_page or has_profile_page or has_portal_menu

    async def _safe_body_text(self, page: Page) -> str:
        try:
            return await page.locator("body").inner_text(timeout=1000)
        except Exception:
            return ""

    def is_received_documents_url(self, url: str) -> bool:
        parsed = urlparse(url)
        return parsed.path.endswith("/consultas/recibidos/comprobantesRecibidos.jsf")

    def is_auth_url(self, url: str) -> bool:
        parsed = urlparse(url)
        return parsed.path.startswith("/auth/")

    def is_authenticated_profile_url(self, url: str) -> bool:
        parsed = urlparse(url)
        return parsed.path.startswith("/sri-en-linea/contribuyente/perfil")

    async def has_received_documents_form(self, page: Page) -> bool:
        try:
            form = page.locator("form[id='frmPrincipal']")
            if await form.count() == 0:
                return False
            required_selects = [
                "frmPrincipal:ano",
                "frmPrincipal:mes",
                "frmPrincipal:dia",
                "frmPrincipal:cmbTipoComprobante",
            ]
            for select_id in required_selects:
                if await page.locator(f"select[id='{select_id}']").count() == 0:
                    return False
            return True
        except Exception:
            return False

    def attach_debug_logging(self, page: Page) -> None:
        if not self.settings.debug_http:
            return

        page.on("request", self._log_request)
        page.on("response", self._log_response)

    def _log_request(self, request) -> None:
        parsed = urlparse(request.url)
        if parsed.netloc != "srienlinea.sri.gob.ec":
            return

        body = self._sanitize_post_data(request.post_data or "")
        if body:
            logger.info("SRI request %s %s payload=%s", request.method, self._sanitize_url(request.url), body)
        else:
            logger.info("SRI request %s %s", request.method, self._sanitize_url(request.url))

    def _log_response(self, response) -> None:
        parsed = urlparse(response.url)
        if parsed.netloc != "srienlinea.sri.gob.ec":
            return

        if self._is_successful_login_response(response):
            self._saw_login_success = True

        logger.info("SRI response %s %s %s", response.status, response.request.method, self._sanitize_url(response.url))

    def _is_successful_login_response(self, response) -> bool:
        parsed = urlparse(response.url)
        query = dict(parse_qsl(parsed.query, keep_blank_values=True))
        is_keycloak_success_redirect = (
            parsed.path.endswith("/login-actions/authenticate")
            and response.request.method == "POST"
            and response.status in {302, 303}
        )
        is_oidc_callback = (
            parsed.path.endswith("/tuportal-internet/GeneraToken.jsp")
            and bool(query.get("code"))
            and bool(query.get("session_state"))
            and response.status in {200, 302, 303}
        )
        return is_keycloak_success_redirect or is_oidc_callback

    def _sanitize_post_data(self, post_data: str) -> str:
        if not post_data:
            return ""

        pairs = parse_qsl(post_data, keep_blank_values=True)
        sanitized: list[tuple[str, str]] = []
        sensitive_keys = {
            "g-recaptcha-response",
            "javax.faces.ViewState",
            "password",
            "clave",
            "session_code",
            "code",
            "session_state",
        }
        for key, value in pairs:
            if key in sensitive_keys:
                sanitized.append((key, self._compact_secret(value)))
            else:
                sanitized.append((key, value))
        return urlencode(sanitized)

    def _sanitize_url(self, url: str) -> str:
        parsed = urlparse(url)
        pairs = parse_qsl(parsed.query, keep_blank_values=True)
        sensitive_keys = {"code", "session_code", "session_state", "tab_id", "execution", "state"}
        sanitized_pairs = [
            (key, self._compact_secret(value) if key in sensitive_keys else value)
            for key, value in pairs
        ]
        return urlunparse(parsed._replace(query=urlencode(sanitized_pairs)))

    def _compact_secret(self, value: str) -> str:
        if len(value) <= 16:
            return "***"
        return f"{value[:8]}...{value[-8:]}(len={len(value)})"

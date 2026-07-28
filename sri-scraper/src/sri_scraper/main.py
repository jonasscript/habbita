import logging

from fastapi import Depends, FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse

from sri_scraper.config import Settings, get_settings
from sri_scraper.received_documents import ReceivedDocumentsService
from sri_scraper.schemas import (
    DocumentDownloadRequest,
    DocumentSearchRequest,
    LoginResponse,
    SearchResponse,
    SessionStatusResponse,
)
from sri_scraper.security import require_api_key
from sri_scraper.sri_session import SriSessionManager


def create_app() -> FastAPI:
    settings = get_settings()
    logging.basicConfig(level=logging.INFO, format="%(levelname)s:%(name)s:%(message)s")
    app = FastAPI(
        title=settings.app_name,
        version=settings.app_version,
        description="API para consultar y descargar comprobantes electronicos recibidos del SRI.",
        docs_url="/docs",
        redoc_url="/redoc",
        openapi_url="/openapi.json",
    )
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.get("/", include_in_schema=False)
    async def root():
        return {"service": settings.app_name, "version": settings.app_version, "docs": "/docs"}

    @app.get("/health")
    async def health():
        return {"status": "ok", "service": "sri-scraper"}

    @app.post(
        "/api/v1/sri/session/login",
        response_model=LoginResponse,
        dependencies=[Depends(require_api_key)],
    )
    async def assisted_login(settings: Settings = Depends(get_settings)):
        authenticated = await SriSessionManager(settings).run_assisted_login()
        return LoginResponse(
            authenticated=authenticated,
            message="SRI session saved" if authenticated else "SRI session was not saved",
        )

    @app.get(
        "/api/v1/sri/session/status",
        response_model=SessionStatusResponse,
        dependencies=[Depends(require_api_key)],
    )
    async def session_status(settings: Settings = Depends(get_settings)):
        authenticated = await SriSessionManager(settings).has_valid_session()
        return SessionStatusResponse(
            authenticated=authenticated,
            message="SRI session is valid" if authenticated else "SRI session is missing or expired",
        )

    @app.post(
        "/api/v1/documents/received/search",
        response_model=SearchResponse,
        dependencies=[Depends(require_api_key)],
    )
    async def search_received_documents(
        request: DocumentSearchRequest,
        settings: Settings = Depends(get_settings),
    ):
        items = await ReceivedDocumentsService(settings).search(request)
        return SearchResponse(total=len(items), items=items)

    @app.get(
        "/api/v1/documents/received/current",
        response_model=SearchResponse,
        dependencies=[Depends(require_api_key)],
    )
    async def current_received_documents(settings: Settings = Depends(get_settings)):
        items = await ReceivedDocumentsService(settings).current()
        return SearchResponse(total=len(items), items=items)

    @app.post(
        "/api/v1/documents/received/download",
        dependencies=[Depends(require_api_key)],
    )
    async def download_received_document(
        request: DocumentDownloadRequest,
        settings: Settings = Depends(get_settings),
    ):
        path = await ReceivedDocumentsService(settings).download(request)
        media_type = "application/xml" if request.format.value == "xml" else "application/pdf"
        return FileResponse(path=path, media_type=media_type, filename=path.name)

    return app


app = create_app()

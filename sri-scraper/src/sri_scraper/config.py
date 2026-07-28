from functools import lru_cache
from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8")

    app_name: str = Field(default="SRI Scraper API", alias="APP_NAME")
    app_version: str = Field(default="0.1.0", alias="APP_VERSION")
    api_key: str = Field(default="change-me-local-token", alias="SRI_SCRAPER_API_KEY")
    state_encryption_key: str | None = Field(default=None, alias="SRI_STATE_ENCRYPTION_KEY")
    storage_state_path: Path = Field(default=Path("storage_state.json"), alias="SRI_STORAGE_STATE_PATH")
    download_dir: Path = Field(default=Path("downloads"), alias="SRI_DOWNLOAD_DIR")
    headless: bool = Field(default=False, alias="SRI_HEADLESS")
    browser_timeout_ms: int = Field(default=45000, alias="SRI_BROWSER_TIMEOUT_MS")
    assisted_login_timeout_seconds: int = Field(default=300, alias="SRI_ASSISTED_LOGIN_TIMEOUT_SECONDS")
    debug_http: bool = Field(default=True, alias="SRI_DEBUG_HTTP")
    default_id: str | None = Field(default=None, alias="SRI_DEFAULT_ID")
    allowed_origins: str = Field(default="*", alias="SRI_ALLOWED_ORIGINS")

    sri_home_url: str = "https://srienlinea.sri.gob.ec/sri-en-linea/inicio"
    sri_received_url: str = (
        "https://srienlinea.sri.gob.ec/comprobantes-electronicos-internet/pages/"
        "consultas/recibidos/comprobantesRecibidos.jsf?&contextoMPT="
        "https://srienlinea.sri.gob.ec/tuportal-internet&pathMPT=Facturaci%F3n%20"
        "Electr%F3nica&actualMPT=Comprobantes%20electr%F3nicos%20recibidos%20"
        "&linkMPT=%2Fcomprobantes-electronicos-internet%2Fpages%2Fconsultas%2F"
        "recibidos%2FcomprobantesRecibidos.jsf%3F&esFavorito=S"
    )
    sri_received_post_url: str = (
        "https://srienlinea.sri.gob.ec/comprobantes-electronicos-internet/pages/"
        "consultas/recibidos/comprobantesRecibidos.jsf"
    )

    @property
    def cors_origins(self) -> list[str]:
        if self.allowed_origins.strip() == "*":
            return ["*"]
        return [origin.strip() for origin in self.allowed_origins.split(",") if origin.strip()]


@lru_cache
def get_settings() -> Settings:
    return Settings()

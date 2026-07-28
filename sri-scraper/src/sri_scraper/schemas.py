from enum import Enum

from pydantic import BaseModel, Field, field_validator


class DocumentFormat(str, Enum):
    xml = "xml"
    pdf = "pdf"


class DocumentSearchRequest(BaseModel):
    recipient_id: str | None = Field(default=None, description="RUC/cedula/pasaporte receptor.")
    year: int = Field(ge=2000, le=2100)
    month: int = Field(ge=1, le=12)
    day: int = Field(ge=0, le=31, description="Use 0 to query all days in the selected month.")
    document_type: str = Field(default="Factura")


class DocumentDownloadRequest(BaseModel):
    access_key: str = Field(min_length=49, max_length=49)
    format: DocumentFormat
    recipient_id: str | None = None
    document_type: str | None = None

    @field_validator("access_key")
    @classmethod
    def access_key_must_be_digits(cls, value: str) -> str:
        if not value.isdigit():
            raise ValueError("access_key must contain only digits")
        return value


class ReceivedDocument(BaseModel):
    number: int | None = None
    issuer_ruc: str | None = None
    issuer_name: str | None = None
    document_type: str | None = None
    series: str | None = None
    access_key: str
    authorization_date: str | None = None
    issue_date: str | None = None
    subtotal: str | None = None
    vat: str | None = None
    total: str | None = None
    xml_link_id: str | None = None
    pdf_link_id: str | None = None
    xml_available: bool = False
    pdf_available: bool = False


class SearchResponse(BaseModel):
    total: int
    items: list[ReceivedDocument]


class SessionStatusResponse(BaseModel):
    authenticated: bool
    message: str


class LoginResponse(BaseModel):
    authenticated: bool
    message: str

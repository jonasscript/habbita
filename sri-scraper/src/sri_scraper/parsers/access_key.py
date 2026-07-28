from dataclasses import dataclass
from datetime import date


DOCUMENT_TYPE_BY_CODE = {
    "01": "Factura",
    "03": "Liquidacion de compra",
    "04": "Nota de credito",
    "05": "Nota de debito",
    "06": "Guia de remision",
    "07": "Comprobante de retencion",
}


@dataclass(frozen=True)
class AccessKeyInfo:
    access_key: str
    issue_date: date
    document_code: str
    document_type: str
    issuer_ruc: str
    environment: str
    series: str
    sequential: str


def parse_access_key(access_key: str) -> AccessKeyInfo:
    if len(access_key) != 49 or not access_key.isdigit():
        raise ValueError("SRI access key must have exactly 49 digits")

    day = int(access_key[0:2])
    month = int(access_key[2:4])
    year = int(access_key[4:8])
    document_code = access_key[8:10]
    issuer_ruc = access_key[10:23]
    environment = access_key[23]
    series = f"{access_key[24:27]}-{access_key[27:30]}-{access_key[30:39]}"
    sequential = access_key[30:39]

    return AccessKeyInfo(
        access_key=access_key,
        issue_date=date(year, month, day),
        document_code=document_code,
        document_type=DOCUMENT_TYPE_BY_CODE.get(document_code, document_code),
        issuer_ruc=issuer_ruc,
        environment=environment,
        series=series,
        sequential=sequential,
    )

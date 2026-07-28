# SRI Scraper API

Microservicio Python/FastAPI para consultar y descargar comprobantes electronicos
recibidos desde SRI en linea.

La primera version usa login asistido con Playwright: el servicio abre Chromium,
tu haces login en la pagina oficial del SRI y luego el servicio reutiliza la
sesion guardada para consultar y descargar XML/PDF.

## Instalacion local

```bash
cd sri-scraper
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
pip install -e .
python -m playwright install chromium
cp .env.example .env
uvicorn sri_scraper.main:app --host 0.0.0.0 --port 8010 --reload
```

Abre `http://localhost:8010/docs`.

## Flujo de uso

1. Configura `SRI_SCRAPER_API_KEY` en `.env`.
2. Ejecuta `POST /api/v1/sri/session/login` con el bearer token.
3. Completa el login manualmente en Chromium.
4. Navega en Chromium a `Facturacion Electronica > Comprobantes electronicos recibidos`.
5. Consulta comprobantes con `POST /api/v1/documents/received/search`.
6. Si SRI muestra captcha incorrecta, presiona `Consultar` manualmente en Chromium y lee la tabla actual con `GET /api/v1/documents/received/current`.
7. Descarga XML/PDF con `POST /api/v1/documents/received/download`.

## Ejemplos

```bash
curl -X POST http://localhost:8010/api/v1/sri/session/login \
  -H "Authorization: Bearer change-me-local-token"
```

```bash
curl -X POST http://localhost:8010/api/v1/documents/received/search \
  -H "Authorization: Bearer change-me-local-token" \
  -H "Content-Type: application/json" \
  -d '{
    "recipient_id": "0930297460001",
    "year": 2026,
    "month": 7,
    "day": 0,
    "document_type": "1"
  }'
```

Si el SRI rechaza la consulta automatizada por reCAPTCHA, realiza la consulta
manualmente en el Chromium abierto y luego lee los resultados visibles:

```bash
curl http://localhost:8010/api/v1/documents/received/current \
  -H "Authorization: Bearer change-me-local-token"
```

```bash
curl -X POST http://localhost:8010/api/v1/documents/received/download \
  -H "Authorization: Bearer change-me-local-token" \
  -H "Content-Type: application/json" \
  -o comprobante.xml \
  -d '{
    "access_key": "1707202601099999999900120010010000000011234567810",
    "format": "xml",
    "recipient_id": "0930297460001"
  }'
```

## Variables de entorno

| Variable | Descripcion |
|---|---|
| `SRI_SCRAPER_API_KEY` | Bearer token que protege el API. |
| `SRI_STATE_ENCRYPTION_KEY` | Opcional. Fernet key para cifrar la sesion Playwright. |
| `SRI_STORAGE_STATE_PATH` | Ruta donde se guarda la sesion del navegador. |
| `SRI_DOWNLOAD_DIR` | Carpeta local donde se guardan XML/PDF descargados. |
| `SRI_HEADLESS` | `false` para login asistido visible, `true` para ejecucion sin UI. |
| `SRI_DEFAULT_ID` | RUC/cedula por defecto si no se envia en el body. |

Para generar una llave Fernet:

```bash
python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"
```

## Pruebas

```bash
cd sri-scraper
pytest
```

## Notas importantes

- Usa este servicio solo con cuentas SRI autorizadas.
- El SRI puede cambiar ids JSF, ViewState o el flujo de autenticacion; por eso
  toda la logica especifica esta encapsulada en `sri_session.py`,
  `received_documents.py` y `parsers/`.
- Si el SRI expira la sesion, ejecuta de nuevo el endpoint de login.

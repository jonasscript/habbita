from fastapi import FastAPI, Depends
from fastapi.testclient import TestClient

from sri_scraper.security import require_api_key


def test_require_api_key_rejects_missing_token():
    app = FastAPI()

    @app.get("/private", dependencies=[Depends(require_api_key)])
    def private():
        return {"ok": True}

    response = TestClient(app).get("/private")

    assert response.status_code == 401


def test_require_api_key_accepts_configured_token():
    app = FastAPI()

    @app.get("/private", dependencies=[Depends(require_api_key)])
    def private():
        return {"ok": True}

    response = TestClient(app).get("/private", headers={"Authorization": "Bearer change-me-local-token"})

    assert response.status_code == 200

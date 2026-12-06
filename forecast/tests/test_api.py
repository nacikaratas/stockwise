from datetime import date, timedelta
from typing import Any

from fastapi.testclient import TestClient

from app.main import app

client = TestClient(app)


def payload(days: int = 60, **extra: Any) -> dict[str, Any]:
    start = date(2026, 1, 1)
    history = [
        {"date": str(start + timedelta(days=i)), "quantity": 5 + (i % 7)} for i in range(days)
    ]
    return {"history": history, **extra}


def test_health() -> None:
    assert client.get("/health").json() == {"status": "ok"}


def test_forecast_contract() -> None:
    res = client.post(
        "/forecast", json=payload(horizon_days=10, lead_time_days=7, service_level=0.9)
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert len(body["forecast"]) == 10
    assert body["forecast"][0]["date"] == "2026-03-02"
    assert set(body) == {
        "model",
        "forecast",
        "avg_daily_demand",
        "demand_sigma",
        "safety_stock",
        "reorder_point",
        "model_errors",
    }
    assert body["reorder_point"] >= body["safety_stock"] >= 0


def test_rejects_short_history() -> None:
    assert client.post("/forecast", json=payload(days=5)).status_code == 422


def test_rejects_gaps_in_history() -> None:
    body = payload(days=30)
    del body["history"][10]
    res = client.post("/forecast", json=body)
    assert res.status_code == 422
    assert "gap" in res.text


def test_rejects_negative_demand_and_bad_service_level() -> None:
    body = payload(days=30)
    body["history"][3]["quantity"] = -1
    assert client.post("/forecast", json=body).status_code == 422
    assert client.post("/forecast", json=payload(service_level=1.2)).status_code == 422

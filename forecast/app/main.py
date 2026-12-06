from __future__ import annotations

from fastapi import FastAPI

from app.forecasting import forecast_demand
from app.schemas import DemandPoint, ForecastRequest, ForecastResponse

app = FastAPI(
    title="stockwise forecast",
    version="1.0.0",
    description="Stateless demand forecasting with backtested model selection.",
)


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.post("/forecast", response_model=ForecastResponse)
def forecast(request: ForecastRequest) -> ForecastResponse:
    result = forecast_demand(
        dates=[p.date for p in request.history],
        values=[p.quantity for p in request.history],
        horizon_days=request.horizon_days,
        lead_time_days=request.lead_time_days,
        service_level=request.service_level,
    )
    return ForecastResponse(
        model=result.model,
        forecast=[DemandPoint(date=d, quantity=q) for d, q in result.forecast],
        avg_daily_demand=result.avg_daily_demand,
        demand_sigma=result.demand_sigma,
        safety_stock=result.safety_stock,
        reorder_point=result.reorder_point,
        model_errors=result.model_errors,
    )

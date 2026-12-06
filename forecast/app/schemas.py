from __future__ import annotations

from datetime import date, timedelta

from pydantic import BaseModel, Field, model_validator

MIN_HISTORY_DAYS = 14
MAX_HISTORY_DAYS = 1100


class DemandPoint(BaseModel):
    date: date
    quantity: float = Field(ge=0)


class ForecastRequest(BaseModel):
    history: list[DemandPoint] = Field(min_length=MIN_HISTORY_DAYS, max_length=MAX_HISTORY_DAYS)
    horizon_days: int = Field(default=30, ge=1, le=90)
    lead_time_days: int = Field(default=7, ge=0, le=365)
    service_level: float = Field(default=0.95, gt=0.5, lt=1)

    @model_validator(mode="after")
    def history_is_contiguous_daily(self) -> ForecastRequest:
        for previous, current in zip(self.history, self.history[1:], strict=False):
            if current.date != previous.date + timedelta(days=1):
                raise ValueError(
                    f"history must be one point per consecutive day; gap at {current.date}"
                )
        return self


class ForecastResponse(BaseModel):
    model: str
    forecast: list[DemandPoint]
    avg_daily_demand: float
    demand_sigma: float
    safety_stock: int
    reorder_point: int
    model_errors: dict[str, float]

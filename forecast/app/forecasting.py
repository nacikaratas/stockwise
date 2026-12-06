"""Demand forecasting: pick the best model by hold-out backtest, then size safety stock.

reorder point = expected demand during the lead time + safety stock
safety stock  = z(service level) * sigma(daily forecast error) * sqrt(lead time)
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import date, timedelta
from statistics import NormalDist
from typing import Any

import numpy as np
import pandas as pd
from statsforecast import StatsForecast
from statsforecast.models import (
    AutoETS,
    CrostonOptimized,
    HistoricAverage,
    SeasonalNaive,
)

SEASON_LENGTH = 7  # weekly seasonality: the dominant pattern in daily demand
MAX_HOLDOUT_DAYS = 14
MIN_HOLDOUT_DAYS = 7


@dataclass(frozen=True)
class ForecastResult:
    model: str
    forecast: list[tuple[date, float]]
    avg_daily_demand: float
    demand_sigma: float
    safety_stock: int
    reorder_point: int
    model_errors: dict[str, float]


def _models() -> list[Any]:
    return [
        HistoricAverage(),
        SeasonalNaive(season_length=SEASON_LENGTH),
        AutoETS(season_length=SEASON_LENGTH),
        CrostonOptimized(),
    ]


def _frame(dates: list[date], values: list[float]) -> pd.DataFrame:
    return pd.DataFrame(
        {"unique_id": "item", "ds": pd.to_datetime(dates), "y": np.asarray(values, dtype=float)}
    )


def _predict(dates: list[date], values: list[float], horizon: int) -> dict[str, np.ndarray]:
    """Fit every candidate on the series and return its `horizon`-day forecast, clipped at zero."""
    sf = StatsForecast(models=_models(), freq="D", n_jobs=1)
    out = sf.forecast(df=_frame(dates, values), h=horizon)
    return {
        str(col): np.clip(out[col].to_numpy(dtype=float), 0.0, None)
        for col in out.columns
        if col not in ("unique_id", "ds")
    }


def forecast_demand(
    dates: list[date],
    values: list[float],
    horizon_days: int,
    lead_time_days: int,
    service_level: float,
) -> ForecastResult:
    if len(dates) != len(values) or len(values) < MAX_HOLDOUT_DAYS:
        raise ValueError("need at least 14 aligned daily observations")

    holdout = max(MIN_HOLDOUT_DAYS, min(MAX_HOLDOUT_DAYS, len(values) // 4))
    train_dates, train_values = dates[:-holdout], values[:-holdout]
    actual = np.asarray(values[-holdout:], dtype=float)

    # 1. Backtest every model on the last `holdout` days.
    backtest = _predict(train_dates, train_values, holdout)
    mae = {name: float(np.mean(np.abs(actual - pred))) for name, pred in backtest.items()}
    rmse = {name: float(np.sqrt(np.mean((actual - pred) ** 2))) for name, pred in backtest.items()}
    best = min(mae, key=lambda name: (mae[name], name))

    # 2. Refit the winner on the full history and forecast forward.
    final = _predict(dates, values, horizon_days)[best]
    start = dates[-1] + timedelta(days=1)
    forecast = [(start + timedelta(days=i), round(float(q), 2)) for i, q in enumerate(final)]

    # 3. Inventory policy.
    avg_daily = float(np.mean(final))
    sigma = max(rmse[best], 0.0)
    z = NormalDist().inv_cdf(service_level)
    safety = z * sigma * math.sqrt(lead_time_days)
    reorder_point = avg_daily * lead_time_days + safety

    return ForecastResult(
        model=best,
        forecast=forecast,
        avg_daily_demand=round(avg_daily, 4),
        demand_sigma=round(sigma, 4),
        safety_stock=math.ceil(safety),
        reorder_point=math.ceil(reorder_point),
        model_errors={name: round(value, 4) for name, value in sorted(mae.items())},
    )

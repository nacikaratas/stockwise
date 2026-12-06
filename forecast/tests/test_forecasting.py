from datetime import date, timedelta

import numpy as np
import pytest

from app.forecasting import forecast_demand


def series(days: int, fn) -> tuple[list[date], list[float]]:  # type: ignore[no-untyped-def]
    start = date(2026, 1, 1)
    dates = [start + timedelta(days=i) for i in range(days)]
    return dates, [float(max(fn(i), 0)) for i in range(days)]


def test_weekly_pattern_is_followed() -> None:
    # Weekdays 20, weekends 4: a seasonal model must beat a flat average.
    dates, values = series(120, lambda i: 4 if (i % 7) in (5, 6) else 20)
    result = forecast_demand(dates, values, horizon_days=14, lead_time_days=7, service_level=0.95)
    by_weekday = {d.weekday(): q for d, q in result.forecast}
    low_day, high_day = dates[5].weekday(), dates[0].weekday()  # the series starts on a Thursday
    assert by_weekday[high_day] > 3 * by_weekday[low_day]
    assert result.model != "HistoricAverage"
    assert result.model_errors["HistoricAverage"] > result.model_errors[result.model]


def test_reorder_point_math() -> None:
    dates, values = series(90, lambda i: 10)
    result = forecast_demand(dates, values, horizon_days=30, lead_time_days=5, service_level=0.95)
    assert result.avg_daily_demand == pytest.approx(10, abs=0.5)
    # constant demand -> (almost) no forecast error -> safety stock near zero, ROP near 5 x 10
    assert result.safety_stock <= 2
    assert 48 <= result.reorder_point <= 54


def test_noisy_demand_needs_more_safety_stock_than_steady_demand() -> None:
    rng = np.random.default_rng(3)
    dates, steady = series(120, lambda i: 10)
    _, noisy = series(120, lambda i: 10 + rng.normal(0, 6))
    a = forecast_demand(dates, steady, 30, 7, 0.95)
    b = forecast_demand(dates, noisy, 30, 7, 0.95)
    assert b.demand_sigma > a.demand_sigma
    assert b.safety_stock > a.safety_stock


def test_higher_service_level_means_more_safety_stock() -> None:
    rng = np.random.default_rng(5)
    dates, noisy = series(120, lambda i: 12 + rng.normal(0, 5))
    low = forecast_demand(dates, noisy, 30, 7, 0.80)
    high = forecast_demand(dates, noisy, 30, 7, 0.99)
    assert high.safety_stock > low.safety_stock


def test_intermittent_demand_is_handled_and_never_negative() -> None:
    rng = np.random.default_rng(9)
    dates, sparse = series(120, lambda i: rng.poisson(0.4) * 3)
    result = forecast_demand(dates, sparse, 30, 10, 0.95)
    assert all(q >= 0 for _, q in result.forecast)
    assert len(result.forecast) == 30
    assert result.forecast[0][0] == dates[-1] + timedelta(days=1)


def test_too_little_history_is_rejected() -> None:
    dates, values = series(10, lambda i: 1)
    with pytest.raises(ValueError):
        forecast_demand(dates, values, 7, 7, 0.95)

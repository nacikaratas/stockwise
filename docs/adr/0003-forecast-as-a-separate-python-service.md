# ADR 0003: Demand forecasting as a stateless Python microservice behind a port

- Status: accepted
- Date: 2026-12-06

## Context

Reorder points should come from demand, not guesses. The best open forecasting libraries for intermittent
and seasonal demand (`statsforecast`: ETS, Croston, seasonal naive) are Python. The stock API is NestJS.

## Decision

- A small **FastAPI service** (`forecast/`) is stateless: it receives a gap-free daily demand history
  and policy inputs (horizon, lead time, service level) and returns the forecast and reorder numbers.
  It has no database and no knowledge of products.
- The NestJS application owns the data. `InventoryService.refreshForecast` assembles the history with
  one SQL query (`generate_series` LEFT JOIN `stock_movements`, complete days only, zeros included), calls
  the `ForecastClient` **port**, and stores the answer in `reorder_suggestions`. The HTTP adapter is the
  only code that knows the wire format; tests use a stub server that speaks it, unit tests use a fake.
- **Model selection by backtest.** The service holds out the last 14 days, fits `HistoricAverage`,
  `SeasonalNaive(7)`, `AutoETS(7)` and `CrostonOptimized`, scores each by MAE and keeps the winner,
  refits it on the full history and forecasts forward. The winning model and every model's error are
  returned and shown in the UI, so the choice is explainable.
- **Policy.** `safety stock = z(service level) * sigma * sqrt(lead time)` with sigma the winner's hold-out
  RMSE; `reorder point = ceil(mean forecast * lead time + safety stock)`.
- A suggestion is only a suggestion: applying it to the product is a separate explicit call.

## Consequences

- Python dependencies (numba, pandas) stay out of the API image; the forecast image is ~1 GB but
  independent and scalable.
- An outage of the forecast service degrades only forecasting: the API answers `503 FORECAST_UNAVAILABLE`
  for that call, every other endpoint keeps working (covered by a test).
- Cold start: numba compiles on the first request (a few seconds); acceptable for an on-demand action.

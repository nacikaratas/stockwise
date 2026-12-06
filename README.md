# stockwise

[![CI](https://github.com/nacikaratas/stockwise/actions/workflows/ci.yml/badge.svg)](https://github.com/nacikaratas/stockwise/actions/workflows/ci.yml)
![TypeScript strict](https://img.shields.io/badge/TypeScript-strict-3178c6)
![Python mypy strict](https://img.shields.io/badge/Python-mypy%20strict-3776ab)
![PostgreSQL 16](https://img.shields.io/badge/PostgreSQL-16-336791)
![License MIT](https://img.shields.io/badge/license-MIT-green)

**ERP inventory and costing engine: exact FIFO and weighted-average valuation under row locks, multi-level
bill-of-materials explosion with recursive CTEs, and demand-forecast driven reorder points from a Python
microservice.**

Part of the *Ledgerline* series (day 5 of 15): the stock module of a fictional mid-size company's finance
and ERP backend. NestJS + PostgreSQL (Kysely, hand-written SQL) for the stock API, FastAPI +
`statsforecast` for forecasting, Next.js for the console.

![Console overview](docs/screenshots/01-console-overview.png)

| FIFO layers and BOM explosion | Same movements, two costing methods |
|---|---|
| ![FIFO layers](docs/screenshots/02-fifo-layers-and-bom.png) | ![FIFO vs WAC](docs/screenshots/03-fifo-vs-wac.png) |

| 100 parallel issues, 60 units | EXPLAIN: FIFO window over 200k layers |
|---|---|
| ![Concurrency](docs/screenshots/04-concurrent-issues.png) | ![EXPLAIN](docs/screenshots/06-explain-fifo-window.png) |

More: [Swagger UI](docs/screenshots/05-swagger-ui.png), [recursive CTE and demand query plans](docs/screenshots/07-explain-bom-and-demand.png).

## Features

- **Stock movements**: receipt, issue and transfer between warehouses, in one transaction each. The
  movement journal is append-only (database trigger); corrections are new movements.
- **FIFO costing**: every receipt is a cost layer. An issue consumes the oldest layers in **one SQL
  statement** (window function over a locked layer set) and records exactly which layers it used. Transfers
  carry each layer's cost *and age* to the destination warehouse.
- **Weighted-average costing (WAC)**: moving average per product and warehouse, `NUMERIC(18,4)`, rounded in
  SQL. One costing method per product.
- **Exactness you can verify**: a pure TypeScript reference model of both methods is checked against the SQL
  on random operation sequences ([ADR 0001](docs/adr/0001-costing-in-sql-with-a-reference-model.md)).
- **Bill of materials**: time-versioned lines (`daterange`), an `EXCLUDE` constraint against overlapping
  revisions, cycle rejection, and a recursive-CTE explosion that returns the tree, aggregated raw-material
  needs, shortages against stock and a rolled-up material cost
  ([ADR 0002](docs/adr/0002-bom-as-time-versioned-graph-recursive-cte.md)).
- **Low-stock alerts**: products at or below their reorder point, ranked by days of cover.
- **Demand forecasting**: a FastAPI service backtests four models (historic average, seasonal naive,
  AutoETS, Croston) on a 14-day hold-out, keeps the winner, and returns safety stock and a reorder point
  for a chosen service level and lead time. Applying the suggestion is an explicit action
  ([ADR 0003](docs/adr/0003-forecast-as-a-separate-python-service.md)).
- **Next.js console**: valuation, FIFO layers, movement booking, BOM explosion, forecast chart.
- Central error handling (domain and PostgreSQL SQLSTATE to HTTP), zod-validated input and config, OpenAPI.

## Architecture

```mermaid
flowchart LR
    UI[Next.js console] -->|REST| API
    subgraph NestJS API
      API[Controllers + zod] --> SVC[InventoryService<br/>use cases]
      SVC -->|port| REPO[(InventoryRepository)]
      SVC -->|port| FC[ForecastClient]
      DOM[Domain: costing reference model,<br/>BOM rules, stock status]
      SVC -.uses.-> DOM
    end
    REPO --> PG[(PostgreSQL 16<br/>row locks, window fn, recursive CTE,<br/>CHECK / EXCLUDE / triggers)]
    FC -->|HTTP| PY[FastAPI forecast service<br/>statsforecast backtest]
```

`domain` has no framework imports. `application` talks to ports. `infrastructure` holds the PostgreSQL
and HTTP adapters, wired together only in `composition.ts`.

## Tech stack

NestJS 11 · TypeScript (strict) · Kysely + raw SQL · node-pg-migrate · PostgreSQL 16 · zod · Jest +
Testcontainers · FastAPI · statsforecast · pytest · ruff · mypy --strict · Next.js 15 · Docker Compose ·
GitHub Actions.

## Quick start

```bash
docker compose up -d --build        # PostgreSQL, forecast service, API (:3000), console (:3001)
npm install
npm run seed                        # 8 products, 2 warehouses, 120 days of history, a 3-level BOM
```

Open <http://localhost:3001> (console) or <http://localhost:3000/docs> (Swagger). Then press
*Recompute forecast* on a product, *Apply suggested reorder point*, and watch the alert panel.

Local development without Docker for the app: `docker compose up -d db forecast`, copy `.env.example` to
`.env`, `npm run migrate && npm run dev`.

## API examples

```bash
# master data
curl -X POST localhost:3000/warehouses -H 'content-type: application/json' -d '{"code":"MAIN","name":"Main"}'
curl -X POST localhost:3000/products   -H 'content-type: application/json' \
  -d '{"sku":"BOLT-M6","name":"Bolt M6","costingMethod":"FIFO","leadTimeDays":7,"reorderPoint":100}'

# 100 units at 2.00, 100 at 3.00, then issue 150: COGS = 100 x 2.00 + 50 x 3.00 = 350.00
curl -X POST localhost:3000/movements/receipt -H 'content-type: application/json' \
  -d '{"productId":"<id>","warehouseId":"<wh>","qty":100,"unitCost":"2.00"}'
curl -X POST localhost:3000/movements/issue -H 'content-type: application/json' \
  -d '{"productId":"<id>","warehouseId":"<wh>","qty":150}'
# -> {"totalCost":"350.0000","onHandAfter":50,"layersConsumed":[{"layerId":1,"qty":100,...},{"layerId":2,"qty":50,...}]}

curl localhost:3000/stock                              # qty and valuation per product and warehouse
curl localhost:3000/products/<id>/layers               # open FIFO layers with running total
curl 'localhost:3000/products/<id>/bom/explode?qty=25&asOf=2026-12-06'
curl -X POST localhost:3000/products/<id>/forecast     # calls the Python service
curl localhost:3000/alerts/low-stock
```

Errors share one shape: `{"error":{"code":"INSUFFICIENT_STOCK","message":"...","details":{...}}}`
(400 validation, 404 unknown id, 409 conflict / overlapping BOM revision, 422 insufficient stock or BOM
cycle, 503 forecast service down).

## Tests

```bash
npm run test:unit        # 27 unit tests, domain coverage > 95%
npx jest test/integration --runInBand   # 31 integration tests on real PostgreSQL (Testcontainers; needs Docker)
npm test                 # everything
cd forecast && python -m venv .venv && .venv/Scripts/pip install -r requirements-dev.txt && pytest   # 11 tests (POSIX: .venv/bin/pip)
```

Highlights: **100 parallel issues against 60 units** (exactly 60 succeed, COGS equals purchase cost),
**80 opposing transfers** without deadlock with stock and value conserved, a **differential test** of the
SQL against the reference model (150 random operations x 6 seeds), BOM explosion vs. reference on random
layered graphs, database constraints exercised with raw SQL, and the real HTTP adapter against a stub that
speaks the forecast service's wire format.

## Project structure

```
src/domain/          costing.ts (reference model), bom.ts, stock-status.ts, errors.ts
src/application/     ports.ts, inventory-service.ts (use cases)
src/infrastructure/  db/pg-inventory-repository.ts, db/schema.ts, http-forecast-client.ts
src/interface/http/  controllers, zod schemas, exception filter
migrations/          versioned SQL
forecast/            FastAPI service (app/, tests/), own Dockerfile
web/                 Next.js console
scripts/             seed.ts, screenshots.ts (Playwright + EXPLAIN evidence)
docs/                adr/, database.md, screenshots/, explain-queries.txt
```

## Engineering decisions

- [ADR 0001](docs/adr/0001-costing-in-sql-with-a-reference-model.md): costing arithmetic in SQL under a row lock, proven by a reference model
- [ADR 0002](docs/adr/0002-bom-as-time-versioned-graph-recursive-cte.md): BOM as a time-versioned edge table and a recursive CTE
- [ADR 0003](docs/adr/0003-forecast-as-a-separate-python-service.md): forecasting as a stateless Python service behind a port
- [Database design, indexes and EXPLAIN output](docs/database.md)

## Live demo (free tier, step by step)

No hosted instance is included. To run one for free: create a Neon project (PostgreSQL 16) and use its
connection string as `DATABASE_URL`; deploy the API from the root `Dockerfile` and the forecast service
from `forecast/Dockerfile` to Render or Koyeb (free web services; the forecast image is ~1 GB, so allow for
a cold start); set `FORECAST_URL` on the API; deploy `web/` to Vercel with
`NEXT_PUBLIC_API_URL` pointing to the API and add the Vercel origin to `CORS_ORIGIN`. Run `npm run seed`
with `API_URL` set to the deployed API.

## Roadmap

- Lots and serial numbers with expiry (FEFO), stock reservations and allocation
- Idempotency-Key on movement endpoints; stock counts and adjustments with approval
- Per-warehouse reorder points, multi-supplier lead-time distributions, purchase-order drafts
- Authentication and tenant isolation (see `tenant-forge` in this series)
- Forecast accuracy tracking over time (MAPE per model) and hierarchical forecasts

## License

MIT

---

## 🇹🇷 Türkçe Özet

**stockwise**, bir ERP stok modülüdür: depolar arası stok hareketleri, **FIFO ve ağırlıklı ortalama maliyet**
hesabı, çok seviyeli **ürün ağacı (BOM) patlatma** ve **talep tahmini** ile yeniden sipariş noktası önerisi.

- Maliyet hesabı PostgreSQL'de tek bir SQL ifadesiyle yapılır (kilit altında pencere fonksiyonu ile FIFO
  katmanları); sonuçlar saf bir TypeScript referans modeliyle rastgele senaryolarda karşılaştırılarak doğrulanır.
- BOM, zaman versiyonlu (`daterange`) bir kenar tablosudur; çakışan revizyonlar `EXCLUDE` kısıtıyla,
  döngüler sorguyla engellenir; patlatma **recursive CTE** ile yapılır.
- FastAPI servisi dört modeli son 14 gün üzerinde geriye dönük test edip en iyisini seçer ve güvenlik stoğu ile
  yeniden sipariş noktasını hesaplar.
- Testler: 27 birim + 31 entegrasyon (Testcontainers, gerçek PostgreSQL) + 11 Python testi; 100 eşzamanlı çıkış,
  ters yönlü transferlerde kilitlenme olmaması ve SQL-referans model farkı testi dahil.
- Çalıştırma: `docker compose up -d --build`, ardından `npm install && npm run seed`; konsol `:3001`, Swagger `:3000/docs`.

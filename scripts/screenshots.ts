/**
 * Produces docs/screenshots/* and docs/explain-*.txt from a running, seeded stack
 * (docker compose up -d && npm run seed): drives the public API, then captures the Next.js console,
 * Swagger and SQL evidence cards with Playwright. EXPLAIN numbers come from a scratch database so the
 * demo data stays clean.
 */
import fs from 'node:fs';
import path from 'node:path';
import { chromium, Page } from 'playwright';
import { Client } from 'pg';
import { migrateUp } from '../src/infrastructure/db/migrate';

const API = process.env.API_URL ?? 'http://localhost:3000';
const WEB = process.env.WEB_URL ?? 'http://localhost:3001';
const ADMIN_URL = process.env.ADMIN_URL ?? 'postgres://stockwise:stockwise@localhost:5432/postgres';
const SCRATCH = 'stockwise_scratch';
const OUT = path.resolve(__dirname, '../docs/screenshots');
const DOCS = path.resolve(__dirname, '../docs');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

async function call<T = unknown>(method: string, p: string, body?: unknown) {
  const res = await fetch(`${API}${p}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
}

function card(title: string, subtitle: string, body: string, width = 1180): string {
  return `<html><body style="margin:0;background:#0d1117;font-family:ui-monospace,Consolas,monospace;color:#c9d1d9">
  <div style="padding:20px 26px;width:${width}px">
    <div style="font:600 18px system-ui;color:#58a6ff">${esc(title)}</div>
    <div style="font:13px system-ui;color:#8b949e;margin:4px 0 14px">${esc(subtitle)}</div>
    <pre style="margin:0;font-size:13px;line-height:1.5;white-space:pre-wrap">${body}</pre></div></body></html>`;
}

async function renderCard(page: Page, file: string, html: string): Promise<void> {
  await page.setContent(html);
  await page.screenshot({ path: path.join(OUT, file), fullPage: true });
  console.log('wrote', file);
}

async function explain(c: Client, sql: string, params: unknown[] = []): Promise<string> {
  const rows = (await c.query(`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)\n${sql}`, params)).rows;
  return rows.map((r) => r['QUERY PLAN'] as string).join('\n');
}
const ms = (plan: string) => /Execution Time: ([\d.]+) ms/.exec(plan)?.[1] ?? '?';

async function main(): Promise<void> {
  fs.mkdirSync(OUT, { recursive: true });
  const products = (await call<{ id: string; sku: string }[]>('GET', '/products')).body;
  const id = (sku: string) => products.find((p) => p.sku === sku)?.id as string;
  if (!id('TYRE-26')) throw new Error('Run `npm run seed` first');

  // ---- forecasts through the real Python service, then adopt the TYRE suggestion (fires an alert)
  for (const sku of ['BOLT-M6', 'SPOKE-36', 'RIM-26', 'TYRE-26', 'TUBE-ST']) {
    const r = await call('POST', `/products/${id(sku)}/forecast`);
    if (r.status !== 200) throw new Error(`forecast ${sku}: ${JSON.stringify(r.body)}`);
  }
  await call('POST', `/products/${id('TYRE-26')}/forecast/apply`);

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1560, height: 1040 } });

  // ---- 1. console overview: TYRE-26 with forecast, alert and applied reorder point
  await page.goto(WEB);
  await page.waitForSelector('text=Backtest MAE');
  await page.waitForSelector('text=reorder');
  await sleep(800);
  await page.screenshot({ path: path.join(OUT, '01-console-overview.png') });

  // ---- 2. FIFO layers across two warehouses + BOM explosion
  await page.click('tr:has-text("RIM-26")');
  await page.waitForSelector('text=Open FIFO cost layers');
  await page.fill('input[aria-label="quantity to build"]', '25');
  await sleep(1500);
  await page.screenshot({ path: path.join(OUT, '02-fifo-layers-and-bom.png') });

  // ---- 3. FIFO vs WAC on identical movements
  const sfx = Date.now().toString(36).toUpperCase();
  const wh = (await call<{ id: string }[]>('GET', '/warehouses')).body[0]?.id as string;
  const rows: string[] = [];
  const results: Record<string, number[]> = {};
  for (const method of ['FIFO', 'WAC'] as const) {
    const p = (
      await call<{ id: string }>('POST', '/products', {
        sku: `CMP-${method}-${sfx}`,
        name: `cmp ${method}`,
        costingMethod: method,
      })
    ).body.id;
    const cogs: number[] = [];
    const book = async (path: string, body: object) =>
      (await call<{ totalCost: string }>('POST', path, { productId: p, warehouseId: wh, ...body }))
        .body;
    await book('/movements/receipt', { qty: 100, unitCost: '10.00' });
    await book('/movements/receipt', { qty: 100, unitCost: '20.00' });
    cogs.push(Number((await book('/movements/issue', { qty: 100 })).totalCost));
    await book('/movements/receipt', { qty: 100, unitCost: '30.00' });
    cogs.push(Number((await book('/movements/issue', { qty: 150 })).totalCost));
    results[method] = cogs;
  }
  const f = (n: number | undefined) => (n ?? 0).toFixed(2).padStart(10);
  rows.push('  receipts: 100 @ 10.00, 100 @ 20.00 | issue 100 | receipt 100 @ 30.00 | issue 150\n');
  rows.push('                         FIFO         WAC');
  rows.push(`  COGS of issue #1  ${f(results.FIFO?.[0])}  ${f(results.WAC?.[0])}`);
  rows.push(`  COGS of issue #2  ${f(results.FIFO?.[1])}  ${f(results.WAC?.[1])}`);
  const totalFifo = (results.FIFO ?? []).reduce((a, b) => a + b, 0);
  const totalWac = (results.WAC ?? []).reduce((a, b) => a + b, 0);
  rows.push(`  total COGS        ${f(totalFifo)}  ${f(totalWac)}`);
  const p2 = await browser.newPage({ viewport: { width: 1240, height: 120 } });
  await renderCard(
    p2,
    '03-fifo-vs-wac.png',
    card(
      'Same movements, two costing methods',
      'FIFO prices an issue at the cost of the oldest layers; WAC at the running average. Both are computed in SQL under a row lock.',
      rows.join('\n'),
    ),
  );

  // ---- 4. concurrency: 100 parallel issues for 60 units
  const race = (
    await call<{ id: string }>('POST', '/products', {
      sku: `RACE-${sfx}`,
      name: 'race',
      costingMethod: 'FIFO',
    })
  ).body.id;
  for (let i = 1; i <= 6; i++) {
    await call('POST', '/movements/receipt', {
      productId: race,
      warehouseId: wh,
      qty: 10,
      unitCost: String(i),
    });
  }
  const t0 = Date.now();
  const outcomes = await Promise.all(
    Array.from({ length: 100 }, () =>
      call<{ error?: { code: string }; totalCost?: string }>('POST', '/movements/issue', {
        productId: race,
        warehouseId: wh,
        qty: 1,
      }),
    ),
  );
  const took = Date.now() - t0;
  const ok = outcomes.filter((o) => o.status === 201);
  const refused = outcomes.filter((o) => o.status === 422);
  const cogs = ok.reduce((s, o) => s + Number(o.body.totalCost), 0);
  const level = (await call<{ qty: number; value: string }[]>('GET', `/stock?productId=${race}`))
    .body[0];
  await renderCard(
    p2,
    '04-concurrent-issues.png',
    card(
      '100 parallel issues of 1 unit against 60 units on hand',
      'Each command locks its stock_levels row, consumes FIFO layers in one statement and rolls back on shortage.',
      `  ${ok.length} x 201 issued\n  ${refused.length} x 422 INSUFFICIENT_STOCK\n\n` +
        `  stock left:          ${level?.qty} units (value ${level?.value})\n` +
        `  COGS booked:         ${cogs.toFixed(2)}   expected 210.00 = 10 x (1+2+3+4+5+6)\n` +
        `  wall time:           ${took} ms for 100 requests`,
    ),
  );

  // ---- 5. Swagger
  await page.goto(`${API}/docs`);
  await page.waitForSelector('.swagger-ui .opblock-tag');
  await page.screenshot({ path: path.join(OUT, '05-swagger-ui.png') });

  // ---- 6. EXPLAIN on a scratch database
  console.log('Building scratch database...');
  const admin = new Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${SCRATCH}`);
  await admin.query(`CREATE DATABASE ${SCRATCH}`);
  const scratchUrl = ADMIN_URL.replace(/\/[^/]*$/, `/${SCRATCH}`);
  await migrateUp(scratchUrl);
  const pg = new Client({ connectionString: scratchUrl });
  await pg.connect();

  await pg.query(
    `INSERT INTO warehouses (id, code, name) VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','WH','wh')`,
  );
  await pg.query(`INSERT INTO products (id, sku, name, costing_method)
                  SELECT ('00000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, 'P-' || g, 'p', 'FIFO'
                    FROM generate_series(1, 50) g`);
  // 300k movements: 50 products x 6000, mostly ISSUE rows spread over ~2 years.
  await pg.query(`INSERT INTO stock_movements (product_id, warehouse_id, kind, qty, unit_cost, total_cost, occurred_at)
                  SELECT ('00000000-0000-4000-8000-' || lpad(((g % 50) + 1)::text, 12, '0'))::uuid,
                         'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                         CASE WHEN g % 10 = 0 THEN 'RECEIPT' ELSE 'ISSUE' END, 1 + g % 9, 1, 1 + g % 9,
                         now() - (g % 730) * interval '1 day' - (g % 86400) * interval '1 second'
                    FROM generate_series(1, 300000) g`);
  // The hot product P-1: 200k layers, all consumed except the newest 40.
  const hot = '00000000-0000-4000-8000-000000000001';
  const mv = (
    await pg.query(
      `SELECT id FROM stock_movements WHERE product_id = $1 AND kind = 'RECEIPT' LIMIT 1`,
      [hot],
    )
  ).rows[0].id as number;
  await pg.query(
    `INSERT INTO cost_layers (product_id, warehouse_id, movement_id, received_at, unit_cost, received_qty, remaining_qty)
                  SELECT $1, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', $2,
                         timestamptz '2020-01-01' + g * interval '1 minute', 2 + (g % 50) / 10.0, 10,
                         CASE WHEN g > 199960 THEN 10 ELSE 0 END
                    FROM generate_series(1, 200000) g`,
    [hot, mv],
  );
  await pg.query(
    `INSERT INTO stock_levels (product_id, warehouse_id, qty) VALUES ($1, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 400)`,
    [hot],
  );
  // A layered BOM: 8 levels x 10 products, every product uses 3 products of the next level.
  await pg.query(`INSERT INTO products (id, sku, name, costing_method)
                  SELECT ('10000000-0000-4000-8000-' || lpad((l * 100 + i)::text, 12, '0'))::uuid, 'B-' || l || '-' || i, 'b', 'WAC'
                    FROM generate_series(0, 7) l, generate_series(0, 9) i`);
  await pg.query(`INSERT INTO bom_lines (parent_id, component_id, qty_per)
                  SELECT ('10000000-0000-4000-8000-' || lpad((l * 100 + i)::text, 12, '0'))::uuid,
                         ('10000000-0000-4000-8000-' || lpad(((l + 1) * 100 + ((i + k * 3) % 10))::text, 12, '0'))::uuid, 1 + k
                    FROM generate_series(0, 6) l, generate_series(0, 9) i, generate_series(0, 2) k`);
  await pg.query('ANALYZE');

  const sizes = (
    await pg.query(`SELECT pg_size_pretty(pg_relation_size('cost_layers')) AS tbl,
                           pg_size_pretty(pg_relation_size('cost_layers_open_idx')) AS open_idx,
                           (SELECT pg_size_pretty(pg_relation_size('stock_movements_demand_idx'))) AS demand_idx,
                           (SELECT pg_size_pretty(pg_relation_size('stock_movements')) ) AS mv_tbl`)
  ).rows[0];
  await pg.query(
    `CREATE INDEX cost_layers_full_idx ON cost_layers (product_id, warehouse_id, received_at, id)`,
  );
  const fullIdx = (
    await pg.query(`SELECT pg_size_pretty(pg_relation_size('cost_layers_full_idx')) AS s`)
  ).rows[0].s as string;
  await pg.query(`DROP INDEX cost_layers_full_idx`);

  await pg.query('BEGIN');
  const fifo = await explain(
    pg,
    `WITH locked AS (
       SELECT id, remaining_qty, unit_cost, received_at FROM cost_layers
        WHERE product_id = $1 AND warehouse_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' AND remaining_qty > 0
        ORDER BY received_at, id FOR UPDATE
     ), plan AS (
       SELECT id, unit_cost, received_at,
              LEAST(remaining_qty, GREATEST(25::bigint - COALESCE(SUM(remaining_qty)
                OVER (ORDER BY received_at, id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0), 0))::bigint AS take
         FROM locked
     ), upd AS (
       UPDATE cost_layers l SET remaining_qty = l.remaining_qty - p.take FROM plan p
        WHERE l.id = p.id AND p.take > 0 RETURNING l.id, p.take, p.unit_cost
     ) SELECT id, take, unit_cost FROM upd`,
    [hot],
  );
  await pg.query('ROLLBACK');

  const bom = await explain(
    pg,
    `WITH RECURSIVE tree AS (
       SELECT b.parent_id, b.component_id, b.qty_per * 10::numeric AS qty, 1 AS depth, ARRAY[b.parent_id, b.component_id] AS path
         FROM bom_lines b WHERE b.parent_id = '10000000-0000-4000-8000-000000000000' AND b.valid_during @> current_date
       UNION ALL
       SELECT b.parent_id, b.component_id, t.qty * b.qty_per, t.depth + 1, t.path || b.component_id
         FROM tree t JOIN bom_lines b ON b.parent_id = t.component_id AND b.valid_during @> current_date
        WHERE b.component_id <> ALL (t.path) AND t.depth < 20
     ) SELECT count(*) AS rows, sum(qty) FROM tree WHERE depth = 8`,
  );
  const bomRows = (
    await pg.query(`WITH RECURSIVE tree AS (
       SELECT b.component_id, b.qty_per::numeric AS qty, 1 AS depth FROM bom_lines b WHERE b.parent_id = '10000000-0000-4000-8000-000000000000'
       UNION ALL SELECT b.component_id, t.qty * b.qty_per, t.depth + 1 FROM tree t JOIN bom_lines b ON b.parent_id = t.component_id)
       SELECT count(*)::int AS n FROM tree`)
  ).rows[0].n as number;

  const demand = await explain(
    pg,
    `SELECT g.d::date AS date, COALESCE(SUM(m.qty), 0)::bigint AS quantity
       FROM generate_series(current_date - 119, current_date, interval '1 day') AS g(d)
       LEFT JOIN stock_movements m ON m.kind = 'ISSUE' AND m.product_id = $1
            AND m.occurred_at >= (g.d AT TIME ZONE 'UTC') AND m.occurred_at < ((g.d + interval '1 day') AT TIME ZONE 'UTC')
      GROUP BY g.d ORDER BY g.d`,
    ['00000000-0000-4000-8000-000000000002'],
  );
  const total = (
    await pg.query(
      'SELECT (SELECT count(*) FROM stock_movements)::int AS m, (SELECT count(*) FROM cost_layers)::int AS l',
    )
  ).rows[0];

  const text = `-- scratch DB: ${total.m} movements, ${total.l} cost layers (only 40 still open), ${bomRows} BOM tree rows below the root
-- sizes: cost_layers ${sizes.tbl}; partial open-layer index ${sizes.open_idx} vs ${fullIdx} for a full index; demand index ${sizes.demand_idx}

-- 1. FIFO consumption of 25 units: lock open layers, window-function plan, UPDATE (rolled back)
${fifo}

-- 2. recursive CTE: explode an 8-level BOM (10 x 3-way fan-out per level)
${bom}

-- 3. gap-filled daily demand, last 120 days of one product (≈5,400 ISSUE rows)
${demand}
`;
  fs.writeFileSync(path.join(DOCS, 'explain-queries.txt'), text);
  await renderCard(
    p2,
    '06-explain-fifo-window.png',
    card(
      'FIFO consumption over 200,000 layers',
      `Only 40 layers are open: the partial index is ${sizes.open_idx} instead of ${fullIdx}. Execution ${ms(fifo)} ms.`,
      esc(fifo),
    ),
  );
  await renderCard(
    p2,
    '07-explain-bom-and-demand.png',
    card(
      'Recursive CTE and gap-filled demand history',
      `BOM explosion ${ms(bom)} ms (${bomRows} tree rows) | demand history over ${total.m} movements ${ms(demand)} ms`,
      `<span style="color:#79c0ff">-- BOM explosion</span>\n${esc(bom)}\n\n<span style="color:#79c0ff">-- demand history</span>\n${esc(demand)}`,
    ),
  );
  await pg.end();
  await admin.query(`DROP DATABASE ${SCRATCH}`);
  await admin.end();
  await browser.close();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});

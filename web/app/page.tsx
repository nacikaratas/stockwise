'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  api,
  ApiError,
  DemandPoint,
  Explosion,
  Layer,
  LowStock,
  Movement,
  num,
  Product,
  StockLevel,
  Suggestion,
  Warehouse,
} from '../lib/api';

function ForecastChart({ history, s }: { history: DemandPoint[]; s: Suggestion | null }) {
  const w = 520;
  const h = 170;
  const pad = 22;
  const forecast = s?.forecast ?? [];
  const all = [...history.map((p) => p.quantity), ...forecast.map((p) => p.quantity)];
  const max = Math.max(1, ...all);
  const n = history.length + forecast.length;
  const x = (i: number) => pad + (i * (w - 2 * pad)) / Math.max(1, n - 1);
  const y = (v: number) => h - pad - (v * (h - 2 * pad)) / max;
  const hist = history.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.quantity).toFixed(1)}`).join(' ');
  const off = history.length;
  const fc = forecast
    .map((p, i) => `${i ? 'L' : 'M'}${x(off + i).toFixed(1)},${y(p.quantity).toFixed(1)}`)
    .join(' ');
  return (
    <svg viewBox={`0 0 ${w} ${h}`} width="100%" role="img" aria-label="Daily demand and forecast">
      <line x1={pad} x2={w - pad} y1={h - pad} y2={h - pad} stroke="#30363d" />
      <path d={hist} fill="none" stroke="#58a6ff" strokeWidth="1.5" />
      {fc && <path d={fc} fill="none" stroke="#d29922" strokeWidth="2" strokeDasharray="5 3" />}
      {forecast.length > 0 && (
        <line x1={x(off)} x2={x(off)} y1={pad / 2} y2={h - pad} stroke="#6e7681" strokeDasharray="2 3" />
      )}
      <text x={pad} y={12} fill="#8b949e" fontSize="10">
        units/day (max {Math.round(max)})
      </text>
      <text x={x(Math.max(0, off - 1))} y={h - 6} fill="#58a6ff" fontSize="10" textAnchor="end">
        history
      </text>
      {forecast.length > 0 && (
        <text x={x(off) + 4} y={h - 6} fill="#d29922" fontSize="10">
          forecast ({s?.model})
        </text>
      )}
    </svg>
  );
}

export default function Page() {
  const [products, setProducts] = useState<Product[]>([]);
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [levels, setLevels] = useState<StockLevel[]>([]);
  const [alerts, setAlerts] = useState<LowStock[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [layers, setLayers] = useState<Layer[]>([]);
  const [moves, setMoves] = useState<Movement[]>([]);
  const [history, setHistory] = useState<DemandPoint[]>([]);
  const [suggestion, setSuggestion] = useState<Suggestion | null>(null);
  const [bomRoot, setBomRoot] = useState('');
  const [bomQty, setBomQty] = useState('10');
  const [bom, setBom] = useState<Explosion | null>(null);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const [form, setForm] = useState({ kind: 'issue', warehouseId: '', toWarehouseId: '', qty: '10', unitCost: '1.00' });

  const guard = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      setError('');
      return await fn();
    } catch (e) {
      setError(e instanceof ApiError ? `${e.code}: ${e.message}` : String(e));
      return undefined;
    }
  }, []);

  const refreshAll = useCallback(async () => {
    await guard(async () => {
      const [p, w, l, a] = await Promise.all([
        api<Product[]>('GET', '/products'),
        api<Warehouse[]>('GET', '/warehouses'),
        api<StockLevel[]>('GET', '/stock'),
        api<LowStock[]>('GET', '/alerts/low-stock'),
      ]);
      setProducts(p);
      setWarehouses(w);
      setLevels(l);
      setAlerts(a);
      setSelected((cur) => cur ?? p.find((x) => x.sku === 'TYRE-26')?.id ?? p[0]?.id ?? null);
      setBomRoot((cur) => cur || (p.find((x) => x.sku === 'BIKE-CITY')?.id ?? ''));
      setForm((f) => ({ ...f, warehouseId: f.warehouseId || w[0]?.id || '', toWarehouseId: f.toWarehouseId || w[1]?.id || '' }));
    });
  }, [guard]);

  const refreshProduct = useCallback(
    async (id: string) => {
      await guard(async () => {
        const [lay, mv, hist] = await Promise.all([
          api<Layer[]>('GET', `/products/${id}/layers`),
          api<Movement[]>('GET', `/products/${id}/movements?limit=8`),
          api<DemandPoint[]>('GET', `/products/${id}/demand?days=90`),
        ]);
        setLayers(lay);
        setMoves(mv);
        setHistory(hist);
        try {
          setSuggestion(await api<Suggestion>('GET', `/products/${id}/forecast`));
        } catch {
          setSuggestion(null);
        }
      });
    },
    [guard],
  );

  useEffect(() => void refreshAll(), [refreshAll]);
  useEffect(() => {
    if (selected) void refreshProduct(selected);
  }, [selected, refreshProduct]);
  useEffect(() => {
    if (!bomRoot) return;
    void guard(async () => setBom(await api<Explosion>('GET', `/products/${bomRoot}/bom/explode?qty=${bomQty || 1}`)));
  }, [bomRoot, bomQty, guard]);

  const totals = useMemo(() => {
    const byProduct = new Map<string, { qty: number; value: number }>();
    for (const l of levels) {
      const cur = byProduct.get(l.productId) ?? { qty: 0, value: 0 };
      byProduct.set(l.productId, { qty: cur.qty + l.qty, value: cur.value + Number(l.value) });
    }
    return byProduct;
  }, [levels]);
  const totalValue = [...totals.values()].reduce((s, v) => s + v.value, 0);
  const product = products.find((p) => p.id === selected);
  const alertOf = (id: string) => alerts.find((a) => a.productId === id);
  const assemblies = products.filter((p) => ['BIKE-CITY', 'WHEEL-ASM', 'FRAME-ST'].includes(p.sku));

  async function submitMovement() {
    if (!selected) return;
    const qty = parseInt(form.qty, 10);
    const base = { productId: selected, warehouseId: form.warehouseId, qty };
    const out = await guard(async () => {
      if (form.kind === 'receipt') return api('POST', '/movements/receipt', { ...base, unitCost: form.unitCost });
      if (form.kind === 'issue') return api('POST', '/movements/issue', base);
      return api('POST', '/movements/transfer', {
        productId: selected, fromWarehouseId: form.warehouseId, toWarehouseId: form.toWarehouseId, qty,
      });
    });
    if (out) {
      setInfo(`${form.kind} of ${qty} booked`);
      await Promise.all([refreshAll(), refreshProduct(selected)]);
    }
  }

  async function recompute() {
    if (!selected) return;
    const s = await guard(() => api<Suggestion>('POST', `/products/${selected}/forecast`));
    if (s) {
      setSuggestion(s);
      setInfo(`forecast refreshed with ${s.model}`);
      await refreshAll();
    }
  }

  async function apply() {
    if (!selected) return;
    const s = await guard(() => api<Suggestion>('POST', `/products/${selected}/forecast/apply`));
    if (s) {
      setSuggestion(s);
      setInfo(`reorder point set to ${s.suggestedReorderPoint}`);
      await refreshAll();
    }
  }

  return (
    <main>
      <header>
        <h1>stockwise</h1>
        <span className="sub">FIFO / weighted-average costing · BOM explosion · demand forecasting</span>
        <div className="stats">
          <div className="stat"><b>{products.length}</b><span>products</span></div>
          <div className={`stat ${alerts.length ? 'warn' : ''}`}><b>{alerts.length}</b><span>below reorder pt</span></div>
          <div className="stat"><b>{num(totalValue, 0)}</b><span>inventory value</span></div>
        </div>
      </header>
      {error && <div className="banner">{error}</div>}

      <div className="cols">
        <section>
          <h2>Stock &amp; valuation</h2>
          <table>
            <thead>
              <tr><th>SKU</th><th>Costing</th><th className="num">On hand</th><th className="num">Value</th><th>Status</th></tr>
            </thead>
            <tbody>
              {products.map((p) => {
                const t = totals.get(p.id);
                const a = alertOf(p.id);
                return (
                  <tr key={p.id} className={p.id === selected ? 'sel' : ''} onClick={() => setSelected(p.id)}>
                    <td>{p.sku}</td>
                    <td><span className={`pill ${p.costingMethod.toLowerCase()}`}>{p.costingMethod}</span></td>
                    <td className="num">{num(t?.qty ?? 0, 0)}</td>
                    <td className="num">{num(t?.value ?? 0)}</td>
                    <td>
                      {a ? (
                        <span className={`pill ${a.status === 'OUT_OF_STOCK' ? 'out' : 'crit'}`}>
                          {a.status === 'OUT_OF_STOCK' ? 'out' : 'reorder'}
                          {a.daysOfCover !== null ? ` · ${a.daysOfCover}d` : ''}
                        </span>
                      ) : p.reorderPoint > 0 ? (
                        <span className="pill okp">ok</span>
                      ) : (
                        <span className="muted">-</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          <h2>Bill of materials</h2>
          <div className="form">
            <select value={bomRoot} onChange={(e) => setBomRoot(e.target.value)}>
              {assemblies.map((p) => <option key={p.id} value={p.id}>{p.sku}</option>)}
            </select>
            <input value={bomQty} onChange={(e) => setBomQty(e.target.value)} aria-label="quantity to build" />
            <span className="muted">units to build</span>
          </div>
          {bom && (
            <>
              <div className="tree" style={{ marginTop: 8 }}>
                {bom.tree.map((n) => (
                  <div key={n.path.join('>')} style={{ paddingLeft: (n.depth - 1) * 16 }}>
                    {n.depth > 1 ? '└ ' : ''}{n.sku} <span className="muted">× {num(n.qty, 0)}</span>
                  </div>
                ))}
              </div>
              <h3>Raw material needs</h3>
              <table className="compact">
                <thead><tr><th>SKU</th><th className="num">Need</th><th className="num">On hand</th><th className="num">Cost</th></tr></thead>
                <tbody>
                  {bom.requirements.map((r) => (
                    <tr key={r.sku}>
                      <td>{r.sku}</td>
                      <td className="num">{num(r.qty, 0)}</td>
                      <td className={`num ${Number(r.shortage) > 0 ? 'short' : ''}`}>{num(r.onHand, 0)}{Number(r.shortage) > 0 ? ` (−${num(r.shortage, 0)})` : ''}</td>
                      <td className="num">{r.cost ? num(r.cost) : 'n/a'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="muted" style={{ marginTop: 6 }}>Rolled-up material cost: <b>{num(bom.rolledUpCost)}</b>{bom.missingCost ? ' (some parts have no cost yet)' : ''}</div>
            </>
          )}
        </section>

        <section>
          {product ? (
            <>
              <div className="detail-head">
                <h2>{product.sku} · {product.name}</h2>
                <span className={`pill ${product.costingMethod.toLowerCase()}`}>{product.costingMethod}</span>
              </div>
              <div className="kv">
                {levels.filter((l) => l.productId === product.id).map((l) => (
                  <div key={l.warehouseId} style={{ display: 'contents' }}>
                    <span className="muted">{l.warehouseCode}</span>
                    <span><b>{num(l.qty, 0)}</b> units · value {num(l.value)} · avg {num(l.avgCost, 4)}</span>
                  </div>
                ))}
              </div>

              <h3>{product.costingMethod === 'FIFO' ? 'Open FIFO cost layers (oldest first)' : 'Weighted-average costing: one moving average per warehouse'}</h3>
              {product.costingMethod === 'FIFO' ? (
                <table className="compact">
                  <thead><tr><th>Received</th><th>WH</th><th className="num">Unit cost</th><th className="num">Left / recv</th><th className="num">Cum.</th></tr></thead>
                  <tbody>
                    {layers.slice(0, 8).map((l) => (
                      <tr key={l.id}>
                        <td className="mono">{l.receivedAt.slice(0, 10)}</td><td>{l.warehouseCode}</td>
                        <td className="num">{num(l.unitCost, 4)}</td>
                        <td className="num">{l.remainingQty} / {l.receivedQty}</td>
                        <td className="num">{l.cumulativeQty}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <div className="muted">New receipts re-blend the average; issues leave it unchanged.</div>
              )}

              <h3>Book a movement</h3>
              <div className="form">
                <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
                  <option value="receipt">receipt</option><option value="issue">issue</option><option value="transfer">transfer</option>
                </select>
                <select value={form.warehouseId} onChange={(e) => setForm({ ...form, warehouseId: e.target.value })}>
                  {warehouses.map((w) => <option key={w.id} value={w.id}>{w.code}</option>)}
                </select>
                {form.kind === 'transfer' && (
                  <select value={form.toWarehouseId} onChange={(e) => setForm({ ...form, toWarehouseId: e.target.value })}>
                    {warehouses.map((w) => <option key={w.id} value={w.id}>→ {w.code}</option>)}
                  </select>
                )}
                <input value={form.qty} onChange={(e) => setForm({ ...form, qty: e.target.value })} aria-label="quantity" />
                {form.kind === 'receipt' && (
                  <input value={form.unitCost} onChange={(e) => setForm({ ...form, unitCost: e.target.value })} aria-label="unit cost" />
                )}
                <button onClick={() => void submitMovement()}>Book</button>
              </div>
              {info && <div className="okmsg">{info}</div>}

              <h3>Recent movements</h3>
              <table className="compact">
                <thead><tr><th>Kind</th><th>WH</th><th className="num">Qty</th><th className="num">Unit</th><th className="num">Total</th></tr></thead>
                <tbody>
                  {moves.map((m) => (
                    <tr key={m.id}>
                      <td>{m.kind.toLowerCase().replace('_', ' ')}</td><td>{m.warehouseCode}</td>
                      <td className="num">{m.qty}</td><td className="num">{num(m.unitCost, 4)}</td><td className="num">{num(m.totalCost)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          ) : (
            <div className="muted">Loading…</div>
          )}
        </section>

        <section>
          <h2>Demand forecast &amp; reorder point</h2>
          <div className="chartbox"><ForecastChart history={history} s={suggestion} /></div>
          <div className="actions">
            <button onClick={() => void recompute()}>Recompute forecast</button>
            <button className="small" disabled={!suggestion} onClick={() => void apply()}>Apply suggested reorder point</button>
          </div>
          {suggestion ? (
            <>
              <div className="kv">
                <span className="muted">Model (backtest winner)</span><b>{suggestion.model}</b>
                <span className="muted">Avg daily demand</span><span>{num(suggestion.avgDailyDemand)} units</span>
                <span className="muted">Forecast error σ</span><span>{num(suggestion.demandSigma)}</span>
                <span className="muted">Lead time / service level</span><span>{suggestion.leadTimeDays} d / {(suggestion.serviceLevel * 100).toFixed(0)}%</span>
                <span className="muted">Safety stock</span><span>{suggestion.safetyStock}</span>
                <span className="muted">Reorder point</span>
                <span><b>{suggestion.suggestedReorderPoint}</b> suggested · {suggestion.currentReorderPoint} current</span>
              </div>
              <h3>Backtest MAE per model (lower is better)</h3>
              <table className="compact">
                <tbody>
                  {Object.entries(suggestion.modelErrors).sort((a, b) => a[1] - b[1]).map(([name, mae]) => (
                    <tr key={name}><td>{name}{name === suggestion.model ? ' ✓' : ''}</td><td className="num">{num(mae)}</td></tr>
                  ))}
                </tbody>
              </table>
            </>
          ) : (
            <div className="muted">No forecast yet. Recompute to run the Python service.</div>
          )}
          <h3>Low-stock alerts</h3>
          {alerts.length === 0 ? <div className="muted">Nothing below its reorder point.</div> : (
            <table className="compact">
              <thead><tr><th>SKU</th><th className="num">On hand</th><th className="num">Reorder pt</th><th className="num">Cover</th></tr></thead>
              <tbody>
                {alerts.map((a) => (
                  <tr key={a.productId} onClick={() => setSelected(a.productId)}>
                    <td>{a.sku}</td><td className="num">{a.onHand}</td><td className="num">{a.reorderPoint}</td>
                    <td className="num">{a.daysOfCover === null ? '-' : `${a.daysOfCover} d`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      </div>
    </main>
  );
}

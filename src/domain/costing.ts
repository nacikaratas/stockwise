import { DomainError, InsufficientStockError } from './errors';

/**
 * Unit costs are NUMERIC(18,4) in PostgreSQL. Here they are bigint "cost ticks" (1 tick = 0.0001),
 * so the reference model is exact and rounds exactly like PostgreSQL's ROUND (half away from zero).
 */
export type Ticks = bigint;
export const TICKS_PER_UNIT = 10_000n;

export function toTicks(decimal: string | number): Ticks {
  const text = typeof decimal === 'number' ? decimal.toFixed(4) : decimal.trim();
  const match = /^(-?)(\d+)(?:\.(\d{1,4}))?\d*$/.exec(text);
  if (!match) throw new DomainError('VALIDATION', `Not a decimal amount: ${text}`);
  const [, sign, whole, frac = ''] = match;
  const ticks = BigInt(whole as string) * TICKS_PER_UNIT + BigInt(frac.padEnd(4, '0'));
  return sign === '-' ? -ticks : ticks;
}

export function formatTicks(ticks: Ticks): string {
  const negative = ticks < 0n;
  const abs = negative ? -ticks : ticks;
  const whole = abs / TICKS_PER_UNIT;
  const frac = (abs % TICKS_PER_UNIT).toString().padStart(4, '0');
  return `${negative ? '-' : ''}${whole}.${frac}`;
}

/** Integer division rounding half away from zero (non-negative operands only). */
function divRound(numerator: bigint, denominator: bigint): bigint {
  return (numerator * 2n + denominator) / (denominator * 2n);
}

// ---------------------------------------------------------------------------------------------
// FIFO
// ---------------------------------------------------------------------------------------------

export interface FifoLayer {
  id: number;
  receivedAt: number; // epoch ms, used for ordering together with id
  unitCost: Ticks;
  remaining: number;
}

export interface LayerConsumption {
  layerId: number;
  qty: number;
  unitCost: Ticks;
}

export interface FifoIssue {
  consumptions: LayerConsumption[];
  totalCost: Ticks;
  layers: FifoLayer[]; // layers after the issue
}

const byAge = (a: FifoLayer, b: FifoLayer): number => a.receivedAt - b.receivedAt || a.id - b.id;

/** Reference implementation of what the SQL window function does: consume the oldest layers first. */
export function issueFifo(layers: readonly FifoLayer[], qty: number): FifoIssue {
  assertPositiveInt(qty);
  const onHand = layers.reduce((sum, l) => sum + l.remaining, 0);
  if (qty > onHand) throw new InsufficientStockError(qty, onHand);

  let left = qty;
  let totalCost = 0n;
  const consumptions: LayerConsumption[] = [];
  const next = [...layers].sort(byAge).map((layer) => {
    if (left === 0 || layer.remaining === 0) return { ...layer };
    const take = Math.min(left, layer.remaining);
    left -= take;
    totalCost += BigInt(take) * layer.unitCost;
    consumptions.push({ layerId: layer.id, qty: take, unitCost: layer.unitCost });
    return { ...layer, remaining: layer.remaining - take };
  });
  return { consumptions, totalCost, layers: next };
}

export function fifoValue(layers: readonly FifoLayer[]): Ticks {
  return layers.reduce((sum, l) => sum + BigInt(l.remaining) * l.unitCost, 0n);
}

// ---------------------------------------------------------------------------------------------
// Weighted average
// ---------------------------------------------------------------------------------------------

export interface WacPosition {
  qty: number;
  avgCost: Ticks;
}

export function receiveWac(position: WacPosition, qty: number, unitCost: Ticks): WacPosition {
  assertPositiveInt(qty);
  if (unitCost < 0n) throw new DomainError('VALIDATION', 'Unit cost cannot be negative');
  const newQty = position.qty + qty;
  const value = BigInt(position.qty) * position.avgCost + BigInt(qty) * unitCost;
  return { qty: newQty, avgCost: divRound(value, BigInt(newQty)) };
}

export function issueWac(
  position: WacPosition,
  qty: number,
): { position: WacPosition; totalCost: Ticks } {
  assertPositiveInt(qty);
  if (qty > position.qty) throw new InsufficientStockError(qty, position.qty);
  return {
    position: { qty: position.qty - qty, avgCost: position.avgCost },
    totalCost: BigInt(qty) * position.avgCost,
  };
}

export function assertPositiveInt(qty: number): void {
  if (!Number.isSafeInteger(qty) || qty <= 0) {
    throw new DomainError('VALIDATION', 'Quantity must be a positive integer');
  }
}

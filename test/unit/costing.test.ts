import {
  FifoLayer,
  formatTicks,
  fifoValue,
  issueFifo,
  issueWac,
  receiveWac,
  toTicks,
} from '../../src/domain/costing';
import { DomainError, InsufficientStockError } from '../../src/domain/errors';

const layer = (id: number, remaining: number, cost: string, day = id): FifoLayer => ({
  id,
  receivedAt: day * 86_400_000,
  unitCost: toTicks(cost),
  remaining,
});

describe('ticks', () => {
  it('round-trips decimals exactly', () => {
    expect(toTicks('12.5')).toBe(125_000n);
    expect(toTicks(0.1 + 0.2)).toBe(3_000n);
    expect(formatTicks(toTicks('7.0001'))).toBe('7.0001');
    expect(formatTicks(-1_500n)).toBe('-0.1500');
    expect(formatTicks(toTicks('3'))).toBe('3.0000');
  });

  it('rejects garbage', () => {
    expect(() => toTicks('abc')).toThrow(DomainError);
  });
});

describe('FIFO', () => {
  const layers = [layer(1, 10, '2.00'), layer(2, 10, '3.00'), layer(3, 10, '4.00')];

  it('consumes the oldest layers first and prices each slice at its own cost', () => {
    const issue = issueFifo(layers, 15);
    expect(issue.consumptions).toEqual([
      { layerId: 1, qty: 10, unitCost: toTicks('2.00') },
      { layerId: 2, qty: 5, unitCost: toTicks('3.00') },
    ]);
    expect(formatTicks(issue.totalCost)).toBe('35.0000');
    expect(issue.layers.map((l) => l.remaining)).toEqual([0, 5, 10]);
  });

  it('orders by age, not by array position', () => {
    const issue = issueFifo([layer(2, 5, '9.00', 5), layer(1, 5, '1.00', 1)], 5);
    expect(formatTicks(issue.totalCost)).toBe('5.0000');
  });

  it('keeps value = remaining x cost consistent with what was consumed', () => {
    const before = fifoValue(layers);
    const issue = issueFifo(layers, 23);
    expect(fifoValue(issue.layers) + issue.totalCost).toBe(before);
  });

  it('rejects overdrafts and invalid quantities', () => {
    expect(() => issueFifo(layers, 31)).toThrow(InsufficientStockError);
    expect(() => issueFifo(layers, 0)).toThrow(DomainError);
    expect(() => issueFifo(layers, 1.5)).toThrow(DomainError);
  });
});

describe('weighted average', () => {
  it('blends receipts into a moving average', () => {
    let p = { qty: 0, avgCost: 0n };
    p = receiveWac(p, 10, toTicks('2.00'));
    p = receiveWac(p, 30, toTicks('4.00'));
    expect(p.qty).toBe(40);
    expect(formatTicks(p.avgCost)).toBe('3.5000');
  });

  it('rounds half away from zero like PostgreSQL ROUND', () => {
    // (1 x 0.0001 + 1 x 0.0002) / 2 = 0.00015 -> 0.0002
    const p = receiveWac({ qty: 1, avgCost: 1n }, 1, 2n);
    expect(p.avgCost).toBe(2n);
  });

  it('issues at the current average without moving it', () => {
    const start = { qty: 40, avgCost: toTicks('3.50') };
    const { position, totalCost } = issueWac(start, 10);
    expect(position).toEqual({ qty: 30, avgCost: toTicks('3.50') });
    expect(formatTicks(totalCost)).toBe('35.0000');
  });

  it('rejects overdrafts and negative cost', () => {
    expect(() => issueWac({ qty: 1, avgCost: 1n }, 2)).toThrow(InsufficientStockError);
    expect(() => receiveWac({ qty: 0, avgCost: 0n }, 1, -1n)).toThrow(DomainError);
  });
});

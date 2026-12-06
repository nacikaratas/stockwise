import { BomEdge, explodeLeaves, wouldCreateCycle } from '../../src/domain/bom';
import { DomainError } from '../../src/domain/errors';
import { daysOfCover, stockStatus } from '../../src/domain/stock-status';

const edge = (parentId: string, componentId: string, qtyPer: number): BomEdge => ({
  parentId,
  componentId,
  qtyPerTicks: BigInt(Math.round(qtyPer * 10_000)),
});

// bike -> 2 wheel, 1 frame ; wheel -> 36 spoke, 1 rim ; frame -> 1 tube
const edges = [
  edge('bike', 'wheel', 2),
  edge('bike', 'frame', 1),
  edge('wheel', 'spoke', 36),
  edge('wheel', 'rim', 1),
  edge('frame', 'tube', 1),
];

describe('wouldCreateCycle', () => {
  it('detects direct and transitive loops', () => {
    expect(wouldCreateCycle(edges, 'bike', 'bike')).toBe(true);
    expect(wouldCreateCycle(edges, 'spoke', 'bike')).toBe(true);
    expect(wouldCreateCycle(edges, 'wheel', 'bike')).toBe(true);
  });

  it('allows legitimate diamonds', () => {
    expect(wouldCreateCycle(edges, 'frame', 'rim')).toBe(false);
    expect(wouldCreateCycle(edges, 'bike', 'spoke')).toBe(false);
  });
});

describe('explodeLeaves', () => {
  it('multiplies quantities down the tree and lists only raw materials', () => {
    const needs = explodeLeaves(edges, 'bike', 3);
    const byId = Object.fromEntries(needs.map((n) => [n.componentId, n.qtyTicks / 10_000n]));
    expect(byId).toEqual({ spoke: 216n, rim: 6n, tube: 3n });
  });

  it('merges a component used on several branches', () => {
    const shared = [...edges, edge('frame', 'spoke', 2)];
    const needs = explodeLeaves(shared, 'bike', 1);
    expect(needs.find((n) => n.componentId === 'spoke')?.qtyTicks).toBe(BigInt(74 * 10_000));
  });

  it('supports fractional quantities exactly', () => {
    const needs = explodeLeaves([edge('a', 'b', 0.5), edge('b', 'c', 0.25)], 'a', 8);
    expect(needs).toEqual([{ componentId: 'c', qtyTicks: BigInt(1 * 10_000) }]);
  });

  it('refuses cyclic data', () => {
    expect(() => explodeLeaves([edge('a', 'b', 1), edge('b', 'a', 1)], 'a', 1)).toThrow(
      DomainError,
    );
  });
});

describe('stock status', () => {
  it('classifies against the reorder point', () => {
    expect(stockStatus(0, 10)).toBe('OUT_OF_STOCK');
    expect(stockStatus(10, 10)).toBe('CRITICAL');
    expect(stockStatus(11, 10)).toBe('OK');
  });

  it('computes days of cover', () => {
    expect(daysOfCover(50, 7.5)).toBe(6);
    expect(daysOfCover(50, 0)).toBeNull();
  });
});

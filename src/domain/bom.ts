import { DomainError } from './errors';

export interface BomEdge {
  parentId: string;
  componentId: string;
  /** Quantity of the component needed for ONE unit of the parent. Decimal scaled by 1e4. */
  qtyPerTicks: bigint;
}

export const MAX_BOM_DEPTH = 20;

/** True when adding parent -> component would close a loop (component already (transitively) uses parent). */
export function wouldCreateCycle(
  edges: readonly BomEdge[],
  parentId: string,
  componentId: string,
): boolean {
  if (parentId === componentId) return true;
  const children = new Map<string, string[]>();
  for (const e of edges)
    children.set(e.parentId, [...(children.get(e.parentId) ?? []), e.componentId]);
  const seen = new Set<string>();
  const stack = [componentId];
  while (stack.length > 0) {
    const node = stack.pop() as string;
    if (node === parentId) return true;
    if (seen.has(node)) continue;
    seen.add(node);
    stack.push(...(children.get(node) ?? []));
  }
  return false;
}

export interface Requirement {
  componentId: string;
  /** Total quantity required, scaled by 1e4 (exact). */
  qtyTicks: bigint;
}

/**
 * Reference model of the recursive CTE: raw-material requirements (leaves) for building `qty` units of
 * `rootId`. Intermediate assemblies are expanded, not listed.
 */
export function explodeLeaves(
  edges: readonly BomEdge[],
  rootId: string,
  qty: number,
): Requirement[] {
  const children = new Map<string, BomEdge[]>();
  for (const e of edges) children.set(e.parentId, [...(children.get(e.parentId) ?? []), e]);

  const totals = new Map<string, bigint>();
  const walk = (id: string, ticks: bigint, path: string[]): void => {
    if (path.length > MAX_BOM_DEPTH) {
      throw new DomainError('BOM_CYCLE', `BOM deeper than ${MAX_BOM_DEPTH} levels under ${rootId}`);
    }
    const kids = children.get(id) ?? [];
    if (kids.length === 0 && id !== rootId) {
      totals.set(id, (totals.get(id) ?? 0n) + ticks);
      return;
    }
    for (const kid of kids) {
      if (path.includes(kid.componentId)) {
        throw new DomainError('BOM_CYCLE', `Cycle detected at ${kid.componentId}`);
      }
      // ticks carries 1e4 scaling once; each level divides the extra 1e4 out again.
      walk(kid.componentId, (ticks * kid.qtyPerTicks) / 10_000n, [...path, kid.componentId]);
    }
  };
  walk(rootId, BigInt(qty) * 10_000n, [rootId]);
  return [...totals.entries()]
    .map(([componentId, qtyTicks]) => ({ componentId, qtyTicks }))
    .sort((a, b) => a.componentId.localeCompare(b.componentId));
}

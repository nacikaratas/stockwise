export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3000';

export interface Product { id: string; sku: string; name: string; costingMethod: 'FIFO' | 'WAC'; leadTimeDays: number; reorderPoint: number }
export interface Warehouse { id: string; code: string; name: string }
export interface StockLevel { productId: string; sku: string; productName: string; costingMethod: 'FIFO' | 'WAC'; warehouseId: string; warehouseCode: string; qty: number; avgCost: string; value: string }
export interface Layer { id: number; warehouseCode: string; receivedAt: string; unitCost: string; receivedQty: number; remainingQty: number; value: string; cumulativeQty: number }
export interface Movement { id: number; kind: string; warehouseCode: string; qty: number; unitCost: string; totalCost: string; reference: string | null; occurredAt: string }
export interface LowStock { productId: string; sku: string; name: string; onHand: number; reorderPoint: number; status: 'OUT_OF_STOCK' | 'CRITICAL' | 'OK'; avgDailyDemand: number | null; daysOfCover: number | null; suggestedReorderPoint: number | null }
export interface DemandPoint { date: string; quantity: number }
export interface Suggestion { model: string; avgDailyDemand: number; demandSigma: number; leadTimeDays: number; serviceLevel: number; safetyStock: number; suggestedReorderPoint: number; currentReorderPoint: number; forecast: DemandPoint[]; modelErrors: Record<string, number>; computedAt: string }
export interface BomNode { sku: string; name: string; depth: number; qty: string; isLeaf: boolean; path: string[] }
export interface BomRequirement { sku: string; name: string; qty: string; onHand: number; shortage: string; unitCost: string | null; cost: string | null }
export interface Explosion { quantity: number; asOf: string; tree: BomNode[]; requirements: BomRequirement[]; rolledUpCost: string; missingCost: boolean }

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : undefined;
  if (!res.ok) {
    const e = json?.error;
    throw new ApiError(res.status, e?.code ?? 'ERROR', e?.message ?? res.statusText);
  }
  return json as T;
}

export const num = (v: string | number, digits = 2): string =>
  Number(v).toLocaleString('en', { minimumFractionDigits: digits, maximumFractionDigits: digits });

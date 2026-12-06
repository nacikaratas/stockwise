export type StockStatus = 'OUT_OF_STOCK' | 'CRITICAL' | 'OK';

/** CRITICAL means at or below the reorder point: time to place a purchase order. */
export function stockStatus(onHand: number, reorderPoint: number): StockStatus {
  if (onHand <= 0) return 'OUT_OF_STOCK';
  return onHand <= reorderPoint ? 'CRITICAL' : 'OK';
}

/** Days until stock-out at the forecast rate; null when there is no demand to divide by. */
export function daysOfCover(onHand: number, avgDailyDemand: number): number | null {
  if (avgDailyDemand <= 0) return null;
  return Math.floor(onHand / avgDailyDemand);
}

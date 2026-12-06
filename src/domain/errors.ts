export type DomainErrorCode =
  | 'VALIDATION'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INSUFFICIENT_STOCK'
  | 'BOM_CYCLE'
  | 'FORECAST_UNAVAILABLE';

/** Base class for every business-rule violation. The HTTP layer maps `code` to a status. */
export class DomainError extends Error {
  constructor(
    readonly code: DomainErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'DomainError';
  }
}

export class InsufficientStockError extends DomainError {
  constructor(requested: number, available: number) {
    super('INSUFFICIENT_STOCK', `Requested ${requested} units but only ${available} on hand`, {
      requested,
      available,
    });
  }
}

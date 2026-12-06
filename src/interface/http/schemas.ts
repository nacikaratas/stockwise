import { z } from 'zod';

const uuid = z.string().uuid();
const qty = z.number().int().positive().max(1_000_000_000);
/** Decimal with at most 4 fraction digits; accepted as number or string, normalised to a string. */
const decimal = z
  .union([z.number(), z.string()])
  .transform((v) => String(v))
  .pipe(
    z
      .string()
      .regex(/^\d{1,14}(\.\d{1,4})?$/, 'expected a non-negative decimal with up to 4 digits'),
  );
const occurredAt = z.coerce.date().optional();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD');

export const idParamSchema = uuid;

export const createWarehouseSchema = z.object({
  code: z.string().regex(/^[A-Z0-9-]{2,16}$/),
  name: z.string().trim().min(1).max(120),
});

export const createProductSchema = z.object({
  sku: z.string().regex(/^[A-Z0-9-]{2,32}$/),
  name: z.string().trim().min(1).max(200),
  costingMethod: z.enum(['FIFO', 'WAC']),
  leadTimeDays: z.number().int().min(0).max(365).default(7),
  reorderPoint: z.number().int().min(0).default(0),
});

export const receiptSchema = z.object({
  productId: uuid,
  warehouseId: uuid,
  qty,
  unitCost: decimal,
  occurredAt,
  reference: z.string().max(200).optional(),
});

export const issueSchema = z.object({
  productId: uuid,
  warehouseId: uuid,
  qty,
  occurredAt,
  reference: z.string().max(200).optional(),
});

export const transferSchema = z.object({
  productId: uuid,
  fromWarehouseId: uuid,
  toWarehouseId: uuid,
  qty,
  occurredAt,
  reference: z.string().max(200).optional(),
});

export const bomLineSchema = z
  .object({
    parentId: uuid,
    componentId: uuid,
    qtyPer: decimal.refine((v) => Number(v) > 0, 'must be greater than zero'),
    validFrom: isoDate.optional(),
    validTo: isoDate.optional(),
  })
  .refine((v) => !(v.validFrom && v.validTo) || v.validTo > v.validFrom, {
    message: 'validTo must be after validFrom',
    path: ['validTo'],
  });

export const explodeQuerySchema = z.object({
  qty: z.coerce.number().int().positive().max(1_000_000).default(1),
  asOf: isoDate.optional(),
});

export const warehouseQuerySchema = z.object({ warehouseId: uuid.optional() });
export const limitSchema = z.object({ limit: z.coerce.number().int().min(1).max(500).default(50) });
export const productQuerySchema = z.object({ productId: uuid.optional() });
export const daysSchema = z.object({ days: z.coerce.number().int().min(1).max(730).default(90) });

import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { InventoryService } from '../../application/inventory-service';
import {
  InventoryRepository,
  LayerView,
  MovementResult,
  MovementView,
  ReorderSuggestion,
} from '../../application/ports';
import { DomainError } from '../../domain/errors';
import { INVENTORY, REPOSITORY } from '../../tokens';
import {
  bomLineSchema,
  createProductSchema,
  createWarehouseSchema,
  daysSchema,
  explodeQuerySchema,
  idParamSchema,
  issueSchema,
  limitSchema,
  productQuerySchema,
  receiptSchema,
  transferSchema,
  warehouseQuerySchema,
} from './schemas';
import { ZodPipe } from './zod.pipe';

const id = () => new ZodPipe(idParamSchema);

const movementView = (m: MovementResult) => ({
  ...m,
  layersConsumed: m.layersConsumed.map((l) => ({ ...l, receivedAt: l.receivedAt.toISOString() })),
});
const layerView = (l: LayerView) => ({ ...l, receivedAt: l.receivedAt.toISOString() });
const journalView = (m: MovementView) => ({ ...m, occurredAt: m.occurredAt.toISOString() });
const suggestionView = (s: ReorderSuggestion) => ({ ...s, computedAt: s.computedAt.toISOString() });

@ApiTags('stockwise')
@Controller()
export class InventoryController {
  constructor(
    @Inject(INVENTORY) private readonly inventory: InventoryService,
    @Inject(REPOSITORY) private readonly repo: InventoryRepository,
  ) {}

  @Get('health')
  health() {
    return { status: 'ok' };
  }

  // ---- master data -------------------------------------------------------------------------

  @Post('warehouses')
  @ApiOperation({ summary: 'Create a warehouse' })
  @ApiBody({ schema: { example: { code: 'MAIN', name: 'Main warehouse' } } })
  createWarehouse(@Body(new ZodPipe(createWarehouseSchema)) body: { code: string; name: string }) {
    return this.repo.createWarehouse(body);
  }

  @Get('warehouses')
  listWarehouses() {
    return this.repo.listWarehouses();
  }

  @Post('products')
  @ApiOperation({ summary: 'Create a product with its costing method (FIFO or WAC)' })
  @ApiBody({
    schema: {
      example: {
        sku: 'BOLT-M6',
        name: 'Bolt M6',
        costingMethod: 'FIFO',
        leadTimeDays: 7,
        reorderPoint: 100,
      },
    },
  })
  createProduct(
    @Body(new ZodPipe(createProductSchema))
    body: Parameters<InventoryRepository['createProduct']>[0],
  ) {
    return this.repo.createProduct(body);
  }

  @Get('products')
  listProducts() {
    return this.repo.listProducts();
  }

  // ---- movements ---------------------------------------------------------------------------

  @Post('movements/receipt')
  @HttpCode(201)
  @ApiOperation({
    summary: 'Receive stock at a unit cost (creates a FIFO layer or moves the average)',
  })
  @ApiBody({
    schema: {
      example: { productId: '<uuid>', warehouseId: '<uuid>', qty: 100, unitCost: '2.5000' },
    },
  })
  async receipt(
    @Body(new ZodPipe(receiptSchema)) body: Parameters<InventoryService['receive']>[0],
  ) {
    return movementView(await this.inventory.receive(body));
  }

  @Post('movements/issue')
  @HttpCode(201)
  @ApiOperation({ summary: 'Issue stock; cost of goods sold comes from the costing method' })
  async issue(@Body(new ZodPipe(issueSchema)) body: Parameters<InventoryService['issue']>[0]) {
    return movementView(await this.inventory.issue(body));
  }

  @Post('movements/transfer')
  @HttpCode(201)
  @ApiOperation({ summary: 'Move stock between warehouses atomically, carrying its cost along' })
  async transfer(
    @Body(new ZodPipe(transferSchema)) body: Parameters<InventoryService['transfer']>[0],
  ) {
    const result = await this.inventory.transfer(body);
    return {
      transferId: result.transferId,
      out: movementView(result.out),
      in: movementView(result.in),
    };
  }

  // ---- stock & valuation -------------------------------------------------------------------

  @Get('stock')
  @ApiQuery({ name: 'productId', required: false })
  @ApiOperation({ summary: 'On-hand quantity and valuation per product and warehouse' })
  stock(@Query(new ZodPipe(productQuerySchema)) query: { productId?: string }) {
    return this.repo.stockLevels(query.productId);
  }

  @Get('products/:id/layers')
  @ApiQuery({ name: 'warehouseId', required: false })
  @ApiOperation({
    summary: 'Open FIFO cost layers with a running cumulative quantity (window function)',
  })
  async layers(
    @Param('id', id()) productId: string,
    @Query(new ZodPipe(warehouseQuerySchema)) q: { warehouseId?: string },
  ) {
    return (await this.repo.layers(productId, q.warehouseId)).map(layerView);
  }

  @Get('products/:id/movements')
  async movements(
    @Param('id', id()) productId: string,
    @Query(new ZodPipe(limitSchema)) q: { limit: number },
  ) {
    return (await this.repo.movements(productId, q.limit)).map(journalView);
  }

  // ---- bill of materials -------------------------------------------------------------------

  @Post('boms')
  @HttpCode(201)
  @ApiOperation({ summary: 'Add a BOM line (rejects cycles and overlapping validity periods)' })
  addBomLine(
    @Body(new ZodPipe(bomLineSchema)) body: Parameters<InventoryService['addBomLine']>[0],
  ) {
    return this.inventory.addBomLine(body);
  }

  @Get('products/:id/bom/explode')
  @ApiOperation({
    summary: 'Multi-level BOM explosion (recursive CTE) with raw-material needs and rolled-up cost',
  })
  explode(
    @Param('id', id()) productId: string,
    @Query(new ZodPipe(explodeQuerySchema)) q: { qty: number; asOf?: string },
  ) {
    return this.inventory.explodeBom(productId, q.qty, q.asOf);
  }

  // ---- alerts & forecasting ----------------------------------------------------------------

  @Get('products/:id/demand')
  @ApiOperation({ summary: 'Daily issued quantity for the last N days (gap-filled with zeros)' })
  async demand(
    @Param('id', id()) productId: string,
    @Query(new ZodPipe(daysSchema)) q: { days: number },
  ) {
    const to = new Date(Date.now() - 86_400_000); // complete days only
    const from = new Date(to.getTime() - (q.days - 1) * 86_400_000);
    return this.repo.demandHistory(
      productId,
      from.toISOString().slice(0, 10),
      to.toISOString().slice(0, 10),
    );
  }

  @Get('alerts/low-stock')
  @ApiOperation({ summary: 'Products at or below their reorder point, most urgent first' })
  lowStock() {
    return this.inventory.lowStock();
  }

  @Post('products/:id/forecast')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Recompute the demand forecast and reorder-point suggestion (calls the Python service)',
  })
  async refreshForecast(@Param('id', id()) productId: string) {
    return suggestionView(await this.inventory.refreshForecast(productId));
  }

  @Get('products/:id/forecast')
  async forecast(@Param('id', id()) productId: string) {
    const suggestion = await this.repo.getSuggestion(productId);
    if (!suggestion)
      throw new DomainError('NOT_FOUND', 'No forecast computed for this product yet');
    return suggestionView(suggestion);
  }

  @Post('products/:id/forecast/apply')
  @HttpCode(200)
  @ApiOperation({ summary: 'Adopt the suggested reorder point for the product' })
  async applySuggestion(@Param('id', id()) productId: string) {
    return suggestionView(await this.inventory.applySuggestion(productId));
  }
}

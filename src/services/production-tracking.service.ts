/**
 * Route tracking state machine (docs/dev/terminadora-route-tracking/model.md
 * I-1..I-17 + Amendment A1). Every transition — report, skip, void, the PO
 * line hook (I-9) and route-end completion (I-10) — lives here, takes the lock
 * chain `sales_orders → production_orders` (I-16) before reading step state,
 * and moves steps with conditional updates (A1-6).
 */
import { Request } from "express";
import type { Knex } from "knex";
import { v4 as uuidv4 } from "uuid";
import { IDataPaginator } from "../database/d.types";
import {
  ProductionOrderStepDAO,
  ReportWithMachine,
  TRACKING_SORT_KEYS,
  type TrackingSortKey,
  toPublicReport,
} from "../dao/production-order-step/production-order-step.dao";
import { ProductionOrderDAO } from "../dao/production-order/production-order.dao";
import { SupplierPurchaseOrderDAO } from "../dao/supplier-purchase-order/supplier-purchase-order.dao";
import { SupplierReceiptDAO } from "../dao/supplier-receipt/supplier-receipt.dao";
import { ProductStockDAO } from "../dao/product-stock/product-stock.dao";
import { rejectUnknownListParams } from "../dao/quotation/quotation.dao";
import {
  ConsumedStockEntry,
  IPalletLabelData,
  IProductionOrderStepRow,
  ITrackedOrderRow,
  ITrackingOrder,
  ITrackingOrderDetail,
  ITrackingStep,
  ITrackingStepDetail,
  ITrackingSummary,
  ITrackingSupplierLine,
  StepUnit,
} from "../interfaces/production-order/production-order-tracking.interfaces";
import {
  ProductionReportCreateInputDTO,
  StepSkipInputDTO,
} from "../dto/input/production-order";
import { parseQueryParams } from "../utils/queryBuilder";
import { assertUuidParam, parseTriStateParam } from "../utils/query-params";
import {
  buildOrderContexts,
  type RawOrderRow,
} from "./corrugator/plan.service";
import { autoFulfillIfComplete } from "./sales-order-fulfillment.service";
import type { ServiceResult } from "./supplier-purchase-order.service";

type Failure = Extract<ServiceResult<never>, { ok: false }>;

const fail = (
  status: number,
  message: string,
  code?: string,
  details?: unknown,
): Failure => ({
  ok: false,
  status,
  message,
  ...(code ? { code } : {}),
  ...(details !== undefined ? { details } : {}),
});

/** Thrown inside a transaction to roll back writes already made. */
class TrackingConflict extends Error {
  constructor(readonly failure: Failure) {
    super(failure.message);
  }
}

const stepDao = new ProductionOrderStepDAO();
const orderDao = new ProductionOrderDAO();
const lineDao = new SupplierPurchaseOrderDAO();
const receiptDao = new SupplierReceiptDAO();
const stockDao = new ProductStockDAO();

const REPORTED_AT_TOLERANCE_MS = 60_000;

const LIST_PARAMS = [
  "page",
  "limit",
  "sortBy",
  "sortOrder",
  "search",
  "machineTypeUuid",
  "finished",
  "companyId",
] as const;
const SUMMARY_PARAMS = ["search", "companyId"] as const;

type LineInfo = { lineId: number; line: ITrackingSupplierLine };

// ── Pure step arithmetic (I-3, I-8) ─────────────────────────────────────────

/** I-3: step k counts in units iff some step j ≤ k converts. */
export function deriveUnits(converts: boolean[]): StepUnit[] {
  let inUnits = false;
  return converts.map((c) => {
    inUnits = inUnits || c;
    return inUnits ? "units" : "sheets";
  });
}

/** A1-4: only step 1 can be closed by its PO line. */
const isLineDriven = (step: IProductionOrderStepRow): boolean =>
  step.number === 1 && step.isSupplier;

const factorOf = (steps: IProductionOrderStepRow[]): number =>
  steps[0]?.sheetsPerUnit ?? 1;

function outputOf(
  step: IProductionOrderStepRow,
  live: Map<number, ReportWithMachine>,
  line: LineInfo | null,
  target: StepUnit,
  factor: number,
): number | null {
  if (step.isSupplier) {
    if (!isLineDriven(step) || !line) return null;
    return target === "units"
      ? (line.line.receivedUnits ?? 0)
      : (line.line.receivedQuantity ?? 0);
  }
  const report = live.get(step.id);
  if (!report) return null;
  return step.unit === "sheets" && target === "units"
    ? report.producedQuantity / factor
    : report.producedQuantity;
}

/** I-8: expected input of `steps[index]`, skipped steps being transparent. */
export function expectedInput(
  steps: IProductionOrderStepRow[],
  index: number,
  live: Map<number, ReportWithMachine>,
  line: LineInfo | null,
  orderQuantity: number,
): number {
  const target = steps[index];
  const factor = factorOf(steps);
  for (let j = index - 1; j >= 0; j--) {
    if (steps[j].status !== "done") continue;
    const out = outputOf(steps[j], live, line, target.unit, factor);
    if (out !== null) return out;
  }
  return target.unit === "units" ? orderQuantity : orderQuantity * factor;
}

/** I-11: the finished quantity in product units. */
const toUnits = (
  quantity: number,
  step: IProductionOrderStepRow,
  factor: number,
): number => (step.unit === "sheets" ? quantity / factor : quantity);

const currentOf = (
  steps: IProductionOrderStepRow[],
): IProductionOrderStepRow | null =>
  steps.find((s) => s.status === "pending") ?? null;

function toTrackingSteps(
  order: { quantity: number },
  steps: IProductionOrderStepRow[],
  live: Map<number, ReportWithMachine>,
  line: LineInfo | null,
  machineTypeUuids: Map<number, string>,
): ITrackingStep[] {
  const current = currentOf(steps);
  const pendingCount = steps.filter((s) => s.status === "pending").length;
  return steps.map((step, index) => {
    const report = live.get(step.id) ?? null;
    const lineDriven = isLineDriven(step) && line !== null;
    let inputQuantity: number | null = null;
    if (lineDriven && step.status !== "skipped") {
      inputQuantity = line!.line.quantity ?? null;
    } else if (report) {
      inputQuantity = report.inputQuantity;
    } else if (current?.id === step.id) {
      inputQuantity = expectedInput(steps, index, live, line, order.quantity);
    }
    return {
      uuid: step.uuid,
      number: step.number,
      name: step.name,
      machineType:
        step.machineTypeId != null && machineTypeUuids.has(step.machineTypeId)
          ? { uuid: machineTypeUuids.get(step.machineTypeId)! }
          : null,
      isSupplier: step.isSupplier,
      convertsToUnits: step.convertsToUnits,
      unit: step.unit,
      status: step.status,
      closesRoute: step.status === "pending" && pendingCount === 1,
      inputQuantity,
      producedQuantity: lineDriven
        ? (line!.line.receivedQuantity ?? 0)
        : (report?.producedQuantity ?? null),
      wasteQuantity: report?.wasteQuantity ?? null,
      closedAt: step.closedAt ?? null,
      closedByUser: step.closedByUser ?? null,
      skipReason: step.skipReason ?? null,
    };
  });
}

// ── Reads ──────────────────────────────────────────────────────────────────

type OrderHeader = {
  id: number;
  uuid: string;
  number: string;
  quantity: number;
  deliveryDate: Date | null;
  completedAt: Date | null;
  completedByUser: string | null;
  product: { uuid: string; code: string; description: string | null };
  customer: { uuid: string; name: string } | null;
};

type Loaded = {
  stepsByOrder: Map<number, IProductionOrderStepRow[]>;
  live: Map<number, ReportWithMachine>;
  lines: Map<number, LineInfo>;
  machineTypeUuids: Map<number, string>;
};

async function loadFor(companyId: number, orderIds: number[]): Promise<Loaded> {
  const steps = await stepDao.stepsOf(orderIds);
  const stepsByOrder = new Map<number, IProductionOrderStepRow[]>();
  for (const s of steps) {
    const list = stepsByOrder.get(s.productionOrderId) ?? [];
    list.push(s);
    stepsByOrder.set(s.productionOrderId, list);
  }
  const [reports, lines, machineTypeUuids] = await Promise.all([
    stepDao.reportsOf(
      steps.map((s) => s.id),
      { liveOnly: true },
    ),
    lineDao.listSeguimientoLinesByOrderIds(companyId, orderIds),
    stepDao.machineTypeUuids([
      ...new Set(
        steps.map((s) => s.machineTypeId).filter((x): x is number => x != null),
      ),
    ]),
  ]);
  return {
    stepsByOrder,
    live: new Map(reports.map((r) => [r.stepId, r])),
    lines: lines as Map<number, LineInfo>,
    machineTypeUuids,
  };
}

function toTrackingOrder(order: OrderHeader, loaded: Loaded): ITrackingOrder {
  const steps = loaded.stepsByOrder.get(order.id) ?? [];
  const line = loaded.lines.get(order.id) ?? null;
  return {
    uuid: order.uuid,
    number: order.number,
    product: order.product,
    customer: order.customer,
    quantity: order.quantity,
    deliveryDate: order.deliveryDate ?? null,
    finished: order.completedAt != null,
    completedAt: order.completedAt ?? null,
    completedByUser: order.completedByUser ?? null,
    sheetsPerUnit: factorOf(steps),
    currentStepUuid: currentOf(steps)?.uuid ?? null,
    steps: toTrackingSteps(
      order,
      steps,
      loaded.live,
      line,
      loaded.machineTypeUuids,
    ),
    supplierLine: line?.line ?? null,
  };
}

export async function getTracking(
  req: Request,
  companyId: number,
): Promise<ServiceResult<IDataPaginator<ITrackingOrder>>> {
  rejectUnknownListParams(req, LIST_PARAMS, TRACKING_SORT_KEYS);
  const query = parseQueryParams(req);
  const finished = parseTriStateParam("finished", req.query.finished);
  const machineTypeUuid = assertUuidParam(
    "machineTypeUuid",
    req.query.machineTypeUuid,
  );
  if (machineTypeUuid && finished === true) {
    return fail(
      400,
      "machineTypeUuid filters open orders; it cannot be combined with finished=true",
      "FILTER_CONFLICT",
    );
  }
  const machineTypeId = machineTypeUuid
    ? ((await stepDao.getMachineTypeId(machineTypeUuid, companyId)) ?? -1)
    : undefined;
  const search = query.search?.trim() || undefined;

  const { rows, totalCount } = await stepDao.listTrackingOrders(
    companyId,
    { search, finished, machineTypeId },
    { page: query.page, limit: query.limit },
    {
      by: (query.sortBy as TrackingSortKey | undefined) ?? "deliveryDate",
      order: query.sortOrder === "desc" ? "desc" : "asc",
    },
  );
  const loaded = await loadFor(
    companyId,
    rows.map((r) => r.id),
  );
  const data = rows.map((r) => toTrackingOrder(r, loaded));
  return {
    ok: true,
    data: {
      success: true,
      data,
      page: query.page,
      limit: query.limit,
      count: data.length,
      totalCount,
      totalPages: Math.ceil(totalCount / query.limit),
    },
  };
}

export async function getTrackingSummary(
  req: Request,
  companyId: number,
): Promise<ITrackingSummary> {
  rejectUnknownListParams(req, SUMMARY_PARAMS, []);
  const search =
    typeof req.query.search === "string"
      ? req.query.search.trim() || undefined
      : undefined;
  const s = await stepDao.trackingSummary(companyId, search);
  return {
    open: s.open,
    finished: s.finished,
    byMachineType: s.byMachineType.map((g) => ({
      machineType: { uuid: g.uuid, name: g.name },
      isSupplier: g.isSupplier,
      count: g.count,
    })),
    unassigned: s.unassigned,
  };
}

async function buildDetail(
  companyId: number,
  orderId: number,
): Promise<ITrackingOrderDetail> {
  const header = await stepDao.trackingHeader(orderId);
  const loaded = await loadFor(companyId, [orderId]);
  const base = toTrackingOrder(header, loaded);
  const steps = loaded.stepsByOrder.get(orderId) ?? [];
  const line = loaded.lines.get(orderId) ?? null;
  const [allReports, finishes, receipts] = await Promise.all([
    stepDao.reportsOf(steps.map((s) => s.id)),
    stepDao.finishInfoOf(
      steps.filter((s) => s.finishedQuantity != null).map((s) => s.id),
    ),
    line ? receiptDao.listByLineIds([line.lineId]) : Promise.resolve(null),
  ]);
  const detailSteps: ITrackingStepDetail[] = await Promise.all(
    base.steps.map(async (view, i) => {
      const row = steps[i];
      const candidates =
        row.status === "pending" && !row.isSupplier
          ? await stepDao.candidateMachines(companyId, row)
          : [];
      const finish = finishes.get(row.id);
      return {
        ...view,
        reports: allReports
          .filter((r) => r.stepId === row.id)
          .map(toPublicReport),
        candidateMachines: candidates.map(({ id: _id, ...c }) => c),
        receipts:
          isLineDriven(row) && line ? (receipts?.get(line.lineId) ?? []) : [],
        finish:
          finish && row.finishedQuantity != null
            ? {
                quantity: row.finishedQuantity,
                consumedQuantity: (row.consumedStock ?? []).reduce(
                  (sum, c) => sum + c.quantity,
                  0,
                ),
                warehouse: finish.warehouse,
                productStock: finish.productStock,
              }
            : null,
      };
    }),
  );
  return { ...base, steps: detailSteps };
}

export async function getSteps(
  companyId: number,
  orderUuid: string,
): Promise<ServiceResult<ITrackingOrderDetail>> {
  const order = await stepDao.getOrderByUuid(orderUuid, companyId);
  if (!order) return fail(404, "Production order not found");
  return { ok: true, data: await buildDetail(companyId, order.id) };
}

// ── Snapshot (I-2, A1-1) ─────────────────────────────────────────────────────

/** The route factor `buildOrderContexts` yields (the value PO send snapshots), else 1. */
async function routeFactor(
  companyId: number,
  order: {
    id: number;
    uuid: string;
    number: string;
    quantity: number;
    routeId: number;
    productId: number;
  },
): Promise<number> {
  const row: RawOrderRow = {
    id: order.id,
    uuid: order.uuid,
    number: order.number,
    deliveryDate: null,
    orderQuantity: order.quantity,
    routeId: order.routeId,
    productId: order.productId,
    productUuid: "",
    productCode: "",
    productDescription: null,
    sheetLength: null,
    sheetWidth: null,
    mandatoryRotation: false,
    allowsRotationRaw: false,
    corrugationScoreLines: null,
    corrugationId: null,
    productionRouteId: null,
    underrunPercentage: 0,
    overrunPercentage: 0,
    customerUuid: null,
    customerName: null,
  };
  const [ctx] = await buildOrderContexts(companyId, [row]);
  const factor = ctx?.sheetsPerUnit;
  return typeof factor === "number" && Number.isFinite(factor) && factor > 0
    ? factor
    : 1;
}

/**
 * Inserts the step rows of a freshly created (or re-snapshotted) order inside
 * the caller's transaction. Legacy orders and orders without an effective
 * route get none (A1-5).
 */
export async function snapshotStepsTrx(
  trx: Knex.Transaction,
  order: {
    id: number;
    uuid: string;
    number: string;
    companyId: number;
    productId: number;
    routeId: number | null;
    quantity: number;
    legacyId?: number | null;
  },
): Promise<void> {
  if (order.legacyId != null) return;
  const effectiveRouteId =
    order.routeId ?? (await stepDao.productRouteId(order.productId, trx));
  if (effectiveRouteId == null) return;
  const stages = await stepDao.stagesForSnapshot(effectiveRouteId, trx);
  if (stages.length === 0) return;
  const lineFactor = await stepDao.lineFactorOf(order.id, trx);
  const sheetsPerUnit =
    lineFactor ??
    (await routeFactor(order.companyId, {
      id: order.id,
      uuid: order.uuid,
      number: order.number,
      quantity: order.quantity,
      routeId: effectiveRouteId,
      productId: order.productId,
    }));
  const units = deriveUnits(stages.map((s) => s.convertsToUnits));
  await stepDao.insertStepsTrx(
    trx,
    stages.map((stage, i) => ({
      companyId: order.companyId,
      productionOrderId: order.id,
      number: i + 1,
      routeStageId: stage.routeStageId,
      machineTypeId: stage.machineTypeId,
      name: stage.name || `Etapa ${i + 1}`,
      isSupplier: stage.isSupplier,
      convertsToUnits: stage.convertsToUnits,
      unit: units[i],
      sheetsPerUnit,
    })),
  );
}

/** Manual `POST /production-orders` (I-2, U-5: same request, own transaction). */
export async function snapshotStepsForOrder(orderId: number): Promise<void> {
  await stepDao.transaction(async (trx) => {
    const order = await stepDao.lockOrderTrx(trx, orderId);
    if (!order) return;
    if ((await stepDao.stepsOf([orderId], trx)).length > 0) return;
    await snapshotStepsTrx(trx, {
      ...order,
      legacyId: await stepDao.legacyIdOf(orderId, trx),
    });
  });
}

/**
 * `PUT /production-orders/:uuid` with a route/product change: re-snapshot when
 * the effective route really changes and nothing happened yet, else
 * ROUTE_IN_PROGRESS. Runs before the order row itself is updated.
 */
export async function resnapshotForUpdate(
  orderId: number,
  next: { routeId: number | null; productId: number },
): Promise<ServiceResult<null>> {
  try {
    return await stepDao.transaction(
      async (trx): Promise<ServiceResult<null>> => {
        // I-16: the line before the order, so a receipt in flight either commits first or waits.
        const line = await lineDao.lockLineOfOrderTrx(trx, orderId);
        const order = await stepDao.lockOrderTrx(trx, orderId);
        if (!order) return { ok: true, data: null };
        const legacyId = await stepDao.legacyIdOf(orderId, trx);
        if (legacyId != null) return { ok: true, data: null };
        if (order.completedAt != null || order.voidedAt != null) {
          return { ok: true, data: null };
        }
        const before = order.routeId ?? order.productionRouteId;
        const after =
          next.routeId ?? (await stepDao.productRouteId(next.productId, trx));
        if (before === after) return { ok: true, data: null };
        const steps = await stepDao.stepsOf([orderId], trx);
        // A receipt booked WIP stock against this route; re-routing would orphan it.
        const started =
          steps.some((s) => s.status !== "pending") ||
          (line?.receivedQuantity ?? 0) > 0 ||
          (await stepDao.countReportsOfOrderTrx(trx, orderId)) > 0;
        if (started) {
          return fail(
            409,
            "The route already has closed steps or received material; it cannot be changed",
            "ROUTE_IN_PROGRESS",
          );
        }
        await stepDao.deleteStepsTrx(trx, orderId);
        await snapshotStepsTrx(trx, {
          ...order,
          productId: next.productId,
          routeId: after,
        });
        return { ok: true, data: null };
      },
    );
  } catch (e) {
    if (e instanceof TrackingConflict) return e.failure;
    throw e;
  }
}

// ── Transitions ────────────────────────────────────────────────────────────

/** I-16: `sales_orders` first, then `FOR UPDATE` on the order (A1-6). */
async function lockChainTrx(
  trx: Knex.Transaction,
  order: { id: number; orderDataId: number | null },
): Promise<ITrackedOrderRow | null> {
  // The line comes first: the receipt path holds it before reaching the order.
  await lineDao.lockLineOfOrderTrx(trx, order.id);
  if (order.orderDataId) {
    const salesOrder = await orderDao.readSalesOrderByOrderDataId(
      order.orderDataId,
    );
    if (salesOrder) await orderDao.lockSalesOrderTrx(trx, salesOrder.uuid);
  }
  return stepDao.lockOrderTrx(trx, order.id);
}

/** I-10 through the existing lifecycle path, with the pedido roll-up as its hook. */
async function completeTrx(
  trx: Knex.Transaction,
  orderId: number,
  username: string,
): Promise<void> {
  await orderDao.setLifecycleTrx(
    trx,
    orderId,
    "completion",
    "set",
    username,
    async (hookTrx, row) => {
      await autoFulfillIfComplete(row.orderDataId, username, hookTrx);
    },
  );
}

/**
 * Route end by report, skip or the A1-3 script: I-10 completion, then the
 * order's still-open line on a sent PO is closed exactly as `PATCH …/close`
 * would (completedAt/By + PO settle), so the PO cannot stay `sent` for good.
 * The I-9 hook is not replayed: the supplier step is already closed.
 */
async function routeEndTrx(
  trx: Knex.Transaction,
  orderId: number,
  username: string,
): Promise<void> {
  await completeTrx(trx, orderId, username);
  const line = await lineDao.lockLineOfOrderTrx(trx, orderId);
  if (!line || line.completedAt != null || line.poStatus !== "sent") return;
  await lineDao.updateLineTrx(trx, line.id, {
    completedAt: trx.fn.now(),
    completedByUser: username,
  });
  await lineDao.settlePurchaseOrderTrx(trx, line.purchaseOrderId, line.poStatus);
}

/** I-11: empty the receipt rows, create the finished row, record both on the step. */
async function finishTrx(
  trx: Knex.Transaction,
  order: ITrackedOrderRow,
  step: IProductionOrderStepRow,
  finishedQuantity: number,
  warehouseId: number,
): Promise<void> {
  const rows = await stepDao.lockReceiptStockTrx(trx, order.id);
  const consumed: ConsumedStockEntry[] = rows.map((r) => ({
    productStockId: r.id,
    quantity: r.quantity,
  }));
  for (const r of rows) {
    if (r.quantity !== 0) await stepDao.setStockQuantityTrx(trx, r.id, 0);
  }
  const stock = await stockDao.insertTrx(trx, {
    uuid: uuidv4(),
    companyId: order.companyId,
    warehouseId,
    productId: order.productId,
    productionOrderId: order.id,
    quantity: finishedQuantity,
  });
  const written = await stepDao.updateStepTrx(trx, step.id, step.status, {
    finishedQuantity,
    finishedProductStockId: stock.id,
    consumedStock: JSON.stringify(consumed),
  });
  if (written === 0) throw conflict();
}

const conflict = (): TrackingConflict =>
  new TrackingConflict(
    fail(409, "The step is no longer the current step", "STEP_NOT_CURRENT"),
  );

async function runTransition<T>(
  body: (trx: Knex.Transaction) => Promise<ServiceResult<T>>,
): Promise<ServiceResult<T>> {
  try {
    return await stepDao.transaction(body);
  } catch (e) {
    if (e instanceof TrackingConflict) return e.failure;
    throw e;
  }
}

function orderStateFailure(order: ITrackedOrderRow): Failure | null {
  if (order.voidedAt != null) {
    return fail(409, "The production order is voided", "ORDER_VOIDED");
  }
  if (order.completedAt != null) {
    return fail(409, "The production order is completed", "ORDER_COMPLETED");
  }
  return null;
}

async function resolveWarehouse(
  companyId: number,
  uuid: string | undefined,
): Promise<ServiceResult<number | null>> {
  if (!uuid) return { ok: true, data: null };
  const warehouse = await stepDao.getWarehouse(uuid, companyId);
  return warehouse
    ? { ok: true, data: warehouse.id }
    : fail(404, "Warehouse not found");
}

function warehouseRule(
  needed: boolean,
  warehouseId: number | null,
): Failure | null {
  if (needed && warehouseId === null) {
    return fail(
      400,
      "This step closes the route: a finished-goods warehouse is required",
      "WAREHOUSE_REQUIRED",
    );
  }
  if (!needed && warehouseId !== null) {
    return fail(
      400,
      "warehouseUuid is only accepted on the step that closes the route",
      "WAREHOUSE_NOT_ALLOWED",
    );
  }
  return null;
}

export async function registerReport(
  companyId: number,
  orderUuid: string,
  stepUuid: string,
  username: string,
  dto: ProductionReportCreateInputDTO,
): Promise<ServiceResult<ITrackingOrderDetail>> {
  const reportedAt = dto.reportedAt ? new Date(dto.reportedAt) : new Date();
  if (reportedAt.getTime() > Date.now() + REPORTED_AT_TOLERANCE_MS) {
    return fail(400, "reportedAt cannot be in the future");
  }
  const found = await stepDao.getOrderByUuid(orderUuid, companyId);
  if (!found) return fail(404, "Production order not found");
  const warehouse = await resolveWarehouse(companyId, dto.warehouseUuid);
  if (!warehouse.ok) return warehouse;
  let machineId: number | null = null;
  if (dto.machineUuid) {
    machineId = await stepDao.getMachineId(dto.machineUuid, companyId);
    if (machineId === null) return fail(404, "Machine not found");
  }

  const outcome = await runTransition(
    async (trx): Promise<ServiceResult<null>> => {
      const order = (await lockChainTrx(trx, found))!;
      const steps = await stepDao.stepsOf([order.id], trx);
      const index = steps.findIndex((s) => s.uuid === stepUuid);
      if (index < 0) return fail(404, "Step not found");
      const step = steps[index];
      const stateFailure = orderStateFailure(order);
      if (stateFailure) return stateFailure;
      if (currentOf(steps)?.id !== step.id) {
        return fail(
          409,
          "Only the current step can be registered",
          "STEP_NOT_CURRENT",
        );
      }
      if (step.isSupplier) {
        return fail(
          409,
          "A supplier step closes through its receipts",
          "STEP_IS_SUPPLIER",
        );
      }
      const previousClose = steps
        .slice(0, index)
        .reduce<number>(
          (latest, s) =>
            s.closedAt ? Math.max(latest, new Date(s.closedAt).getTime()) : latest,
          -Infinity,
        );
      if (reportedAt.getTime() < previousClose) {
        return fail(
          400,
          "reportedAt is earlier than the previous step's close",
          "REPORTED_BEFORE_PREVIOUS_STEP",
          { previousClosedAt: new Date(previousClose).toISOString() },
        );
      }
      const closesRoute =
        steps.filter((s) => s.status === "pending").length === 1;
      const rule = warehouseRule(closesRoute, warehouse.data);
      if (rule) return rule;
      if (machineId !== null) {
        const candidates = await stepDao.candidateMachines(companyId, step);
        if (!candidates.some((c) => c.id === machineId)) {
          return fail(
            400,
            "The machine is not a candidate for this step",
            "MACHINE_NOT_CANDIDATE",
          );
        }
      }
      const reports = await stepDao.reportsOf(
        steps.map((s) => s.id),
        { liveOnly: true },
        trx,
      );
      const live = new Map(reports.map((r) => [r.stepId, r]));
      const line =
        (
          await lineDao.listSeguimientoLinesByOrderIds(companyId, [order.id])
        ).get(order.id) ?? null;
      const input = expectedInput(
        steps,
        index,
        live,
        line as LineInfo | null,
        order.quantity,
      );
      if (
        dto.producedQuantity + dto.wasteQuantity > input &&
        dto.confirmMismatch !== true
      ) {
        return fail(
          409,
          "Produced plus waste exceed the step's input",
          "QUANTITY_MISMATCH",
          {
            input,
            produced: dto.producedQuantity,
            waste: dto.wasteQuantity,
          },
        );
      }

      const written = await stepDao.updateStepTrx(trx, step.id, "pending", {
        status: "done",
        closedAt: reportedAt,
        closedByUser: username,
      });
      if (written === 0) throw conflict();
      await stepDao.insertReportTrx(trx, {
        uuid: uuidv4(),
        companyId,
        stepId: step.id,
        unit: step.unit,
        inputQuantity: input,
        producedQuantity: dto.producedQuantity,
        wasteQuantity: dto.wasteQuantity,
        machineId,
        operator: dto.operator ?? username,
        notes: dto.notes ?? null,
        reportedAt,
        reportedByUser: username,
      });
      if (closesRoute) {
        await finishTrx(
          trx,
          order,
          { ...step, status: "done" },
          toUnits(dto.producedQuantity, step, factorOf(steps)),
          warehouse.data!,
        );
        await routeEndTrx(trx, order.id, username);
      }
      return { ok: true, data: null };
    },
  );
  if (!outcome.ok) return outcome;
  return { ok: true, data: await buildDetail(companyId, found.id) };
}

export async function skipStep(
  companyId: number,
  orderUuid: string,
  stepUuid: string,
  username: string,
  dto: StepSkipInputDTO,
): Promise<ServiceResult<ITrackingOrderDetail>> {
  const found = await stepDao.getOrderByUuid(orderUuid, companyId);
  if (!found) return fail(404, "Production order not found");
  const warehouse = await resolveWarehouse(companyId, dto.warehouseUuid);
  if (!warehouse.ok) return warehouse;

  const outcome = await runTransition(
    async (trx): Promise<ServiceResult<null>> => {
      const order = (await lockChainTrx(trx, found))!;
      const steps = await stepDao.stepsOf([order.id], trx);
      const index = steps.findIndex((s) => s.uuid === stepUuid);
      if (index < 0) return fail(404, "Step not found");
      const step = steps[index];
      const stateFailure = orderStateFailure(order);
      if (stateFailure) return stateFailure;
      if (currentOf(steps)?.id !== step.id) {
        return fail(
          409,
          "Only the current step can be skipped",
          "STEP_NOT_CURRENT",
        );
      }
      const closesRoute =
        steps.filter((s) => s.status === "pending").length === 1;
      // Only the line-driven step 1 closes a route without a stock move: any
      // other closing step (a later supplier step included) finishes like I-11.
      const movesStock = closesRoute && !isLineDriven(step);
      const rule = warehouseRule(movesStock, warehouse.data);
      if (rule) return rule;

      let input = 0;
      if (movesStock) {
        const reports = await stepDao.reportsOf(
          steps.map((s) => s.id),
          { liveOnly: true },
          trx,
        );
        const line =
          (
            await lineDao.listSeguimientoLinesByOrderIds(companyId, [order.id])
          ).get(order.id) ?? null;
        input = expectedInput(
          steps,
          index,
          new Map(reports.map((r) => [r.stepId, r])),
          line as LineInfo | null,
          order.quantity,
        );
      }

      const written = await stepDao.updateStepTrx(trx, step.id, "pending", {
        status: "skipped",
        closedAt: trx.fn.now(),
        closedByUser: username,
        skipReason: dto.reason,
      });
      if (written === 0) throw conflict();
      if (movesStock) {
        await finishTrx(
          trx,
          order,
          { ...step, status: "skipped" },
          toUnits(input, step, factorOf(steps)),
          warehouse.data!,
        );
      }
      if (closesRoute) await routeEndTrx(trx, order.id, username);
      return { ok: true, data: null };
    },
  );
  if (!outcome.ok) return outcome;
  return { ok: true, data: await buildDetail(companyId, found.id) };
}

export async function voidReport(
  companyId: number,
  orderUuid: string,
  reportUuid: string,
  username: string,
): Promise<ServiceResult<ITrackingOrderDetail>> {
  const found = await stepDao.getOrderByUuid(orderUuid, companyId);
  if (!found) return fail(404, "Production order not found");

  const outcome = await runTransition(
    async (trx): Promise<ServiceResult<null>> => {
      const order = (await lockChainTrx(trx, found))!;
      const steps = await stepDao.stepsOf([order.id], trx);
      const report = await stepDao.getReportByUuidTrx(
        trx,
        reportUuid,
        companyId,
      );
      const index = report
        ? steps.findIndex((s) => s.id === report.stepId)
        : -1;
      if (!report || index < 0) return fail(404, "Report not found");
      const step = steps[index];
      if (report.voidedAt != null) {
        return fail(
          409,
          "The report is already voided",
          "REPORT_ALREADY_VOIDED",
        );
      }
      if (order.voidedAt != null) {
        return fail(409, "The production order is voided", "ORDER_VOIDED");
      }
      if (steps.slice(index + 1).some((s) => s.status !== "pending")) {
        return fail(
          409,
          "A later step is already closed; void it first",
          "LATER_STEP_CLOSED",
        );
      }
      const closedTheRoute = !steps.some((s) => s.status === "pending");
      if (order.completedAt != null && !closedTheRoute) {
        return fail(
          409,
          "The production order is completed",
          "ORDER_COMPLETED",
        );
      }

      if (step.finishedQuantity != null) {
        const consumed = step.consumedStock ?? [];
        const finishedId = step.finishedProductStockId;
        const held = await stepDao.lockStockRowsTrx(trx, [
          ...consumed.map((c) => c.productStockId),
          ...(finishedId != null ? [finishedId] : []),
        ]);
        if (
          finishedId != null &&
          held.get(finishedId) !== step.finishedQuantity
        ) {
          return fail(
            409,
            "The finished stock row was changed since the route closed",
            "FINISHED_STOCK_CHANGED",
            {
              finishedQuantity: step.finishedQuantity,
              current: held.get(finishedId) ?? null,
            },
          );
        }
        for (const c of consumed) {
          if (c.quantity !== 0 && held.has(c.productStockId)) {
            await stepDao.addStockQuantityTrx(
              trx,
              c.productStockId,
              c.quantity,
            );
          }
        }
        const reopened = await stepDao.updateStepTrx(trx, step.id, "done", {
          status: "pending",
          closedAt: null,
          closedByUser: null,
          finishedQuantity: null,
          finishedProductStockId: null,
          consumedStock: null,
        });
        if (reopened === 0) throw conflict();
        if (finishedId != null)
          await stepDao.deleteStockRowTrx(trx, finishedId);
      } else {
        const reopened = await stepDao.updateStepTrx(trx, step.id, "done", {
          status: "pending",
          closedAt: null,
          closedByUser: null,
        });
        if (reopened === 0) throw conflict();
      }
      // I-3: the reopened step is pending again, so it follows the live flags.
      await stepDao.refreshPendingFromTypesTrx(trx, order.id);
      if ((await stepDao.voidReportTrx(trx, report.id, username)) === 0) {
        throw new TrackingConflict(
          fail(409, "The report is already voided", "REPORT_ALREADY_VOIDED"),
        );
      }
      if (order.completedAt != null) {
        await orderDao.setLifecycleTrx(
          trx,
          order.id,
          "completion",
          "cancel",
          username,
        );
      }
      return { ok: true, data: null };
    },
  );
  if (!outcome.ok) return outcome;
  return { ok: true, data: await buildDetail(companyId, found.id) };
}

// ── Hooks from the supplier flow (I-9, A1-1, A1-2) ─────────────────────────

/**
 * Inside a receipt / line-close transaction, right after the line lock: takes
 * the rest of the I-16 chain and says whether the order's route is finished.
 */
export async function routeFinishedTrx(
  trx: Knex.Transaction,
  productionOrderId: number,
): Promise<boolean> {
  const found = await stepDao.getOrderById(productionOrderId, trx);
  if (!found) return false;
  const order = await lockChainTrx(trx, found);
  if (!order || order.completedAt == null) return false;
  const steps = await stepDao.stepsOf([order.id], trx);
  return steps.length > 0 && !steps.some((s) => s.status === "pending");
}

/** A1-2: a new receipt on a finished route would create stock the finish never consumed. */
export async function guardLineWriteTrx(
  trx: Knex.Transaction,
  productionOrderId: number,
): Promise<Failure | null> {
  return (await routeFinishedTrx(trx, productionOrderId))
    ? fail(
        409,
        "The production order's route is finished; void its closing report first",
        "ORDER_ROUTE_FINISHED",
      )
    : null;
}

/**
 * I-9: the order's PO line just completed (same transaction, locks already
 * held by `guardLineWriteTrx`). Step 1 closes when it is a pending supplier
 * step; then route end (I-10) applies — routeless orders included (A1-5).
 */
export async function onLineCompletedTrx(
  trx: Knex.Transaction,
  productionOrderId: number,
  username: string,
): Promise<void> {
  const order = await stepDao.lockOrderTrx(trx, productionOrderId);
  if (!order || order.voidedAt != null) return;
  const steps = await stepDao.stepsOf([order.id], trx);
  const first = steps[0];
  if (first && isLineDriven(first) && first.status === "pending") {
    const written = await stepDao.updateStepTrx(trx, first.id, "pending", {
      status: "done",
      closedAt: trx.fn.now(),
      closedByUser: username,
    });
    if (written > 0) first.status = "done";
  }
  if (order.completedAt == null && !steps.some((s) => s.status === "pending")) {
    await completeTrx(trx, order.id, username);
  }
}

/** A1-1: the line's sheets per unit overwrites the frozen factor while nothing was produced. */
export async function applyLineFactorTrx(
  trx: Knex.Transaction,
  productionOrderId: number,
  sheetsPerUnit: number,
): Promise<void> {
  if (!(sheetsPerUnit > 0)) return;
  const order = await stepDao.lockOrderTrx(trx, productionOrderId);
  if (!order) return;
  await stepDao.applyLineFactorTrx(trx, productionOrderId, sheetsPerUnit);
}

/** A1-6: the manual `complete/cancel` must not reopen an order with nothing pending. */
export async function manualUncompleteBlockedTrx(
  trx: Knex.Transaction,
  productionOrderId: number,
): Promise<Failure | null> {
  await stepDao.lockOrderTrx(trx, productionOrderId);
  const steps = await stepDao.stepsOf([productionOrderId], trx);
  if (steps.length > 0 && !steps.some((s) => s.status === "pending")) {
    return fail(
      409,
      "The route is finished; void its closing report to reopen the order",
      "ROUTE_FINISHED_USE_VOID",
    );
  }
  return null;
}

/** A1-3 script: complete one order whose route is finished, through I-10. */
export async function completeFinishedRoute(
  orderId: number,
  username: string,
): Promise<boolean> {
  return stepDao.transaction(async (trx) => {
    const found = await stepDao.getOrderById(orderId, trx);
    if (!found) return false;
    const order = await lockChainTrx(trx, found);
    if (!order || order.voidedAt != null || order.completedAt != null) {
      return false;
    }
    const steps = await stepDao.stepsOf([orderId], trx);
    if (steps.length === 0 || steps.some((s) => s.status === "pending")) {
      return false;
    }
    await routeEndTrx(trx, orderId, username);
    return true;
  });
}

export const finishedRouteOrderIds = (companyId: number): Promise<number[]> =>
  stepDao.finishedRouteOrderIds(companyId);

// ── Label (I-14) ─────────────────────────────────────────────────────────

export async function getLabel(
  companyId: number,
  orderUuid: string,
): Promise<ServiceResult<IPalletLabelData>> {
  const order = await stepDao.getOrderByUuid(orderUuid, companyId, {
    includeLegacy: true,
  });
  if (!order) return fail(404, "Production order not found");
  if (order.voidedAt != null) {
    return fail(409, "The production order is voided", "ORDER_VOIDED");
  }
  const [source, steps] = await Promise.all([
    stepDao.labelSource(order.id),
    stepDao.stepsOf([order.id]),
  ]);
  const closing = steps.find((s) => s.finishedQuantity != null);
  let finishedQuantity: number | null = null;
  if (order.completedAt != null) {
    // A2: a route closed on its supplier step stores no finishedQuantity (I-11 moves no stock).
    finishedQuantity = closing
      ? closing.finishedQuantity
      : await stepDao.receivedUnitsOf(order.id, companyId);
  }
  const n = (v: unknown): number => Number(v ?? 0) || 0;
  const palletization =
    source.palletizationId != null
      ? {
          uuid: source.palletizationUuid as string,
          name: source.palletizationName as string,
          boxesPerPackage: n(source.boxesPerPackage),
          packagesPerLevel: n(source.packagesPerLevel),
          levelsPerPallet: n(source.levelsPerPallet),
          additionalPackages: n(source.additionalPackages),
          boxesPerPallet:
            n(source.boxesPerPackage) *
            (n(source.packagesPerLevel) * n(source.levelsPerPallet) +
              n(source.additionalPackages)),
        }
      : null;
  return {
    ok: true,
    data: {
      productionOrder: { uuid: source.uuid, number: source.number },
      customer:
        source.customerName != null ? { name: source.customerName } : null,
      deliveryAddress: source.deliveryAddress ?? null,
      salesOrder:
        source.salesOrderId != null
          ? {
              number: source.salesOrderNumber,
              purchaseOrder: source.salesOrderPurchaseOrder ?? null,
            }
          : null,
      orderedQuantity: Number(source.quantity),
      finishedQuantity,
      product: {
        uuid: source.productUuid,
        code: source.productCode,
        description: source.productDescription ?? null,
        palletizing: {
          boxesPerPackage: source.productBoxesPerPackage ?? null,
          packagesPerPallet: source.productPackagesPerPallet ?? null,
          packagesPerLevel: source.productPackagesPerLevel ?? null,
          levelsPerPallet: source.productLevelsPerPallet ?? null,
        },
      },
      route: steps.map((s) => ({
        number: s.number,
        name: s.name,
        status: s.status,
      })),
      palletization,
      labelsPerPallet: Math.max(1, n(source.labelsPerPallet)),
      labelText: source.labelText ?? null,
    },
  };
}

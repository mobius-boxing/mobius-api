import type { Knex } from "knex";
import { db } from "../../database/registry";
import {
  IProductionOrderStepRow,
  IProductionReportRow,
  IProductionReport,
  ITrackedOrderRow,
  ITrackingCandidateMachine,
  StepSnapshotInput,
  StepUnit,
} from "../../interfaces/production-order/production-order-tracking.interfaces";
import { orderByColumn } from "../../utils/queryBuilder";
import { toCountOut } from "../../utils/numbers";

const STEPS = "production_order_steps";
const REPORTS = "production_order_reports";

export const TRACKING_SORT_KEYS = [
  "deliveryDate",
  "number",
  "customerName",
  "productCode",
] as const;
export type TrackingSortKey = (typeof TRACKING_SORT_KEYS)[number];

export type TrackingListFilters = {
  search?: string;
  finished?: boolean;
  /** Resolved id; `-1` when the uuid matched nothing in the company. */
  machineTypeId?: number;
};

/** The base row of `GET /tracking`, before steps and the line are attached. */
export type TrackingOrderListRow = {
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

export type ReportWithMachine = IProductionReportRow & {
  machine: { uuid: string; code: string | null } | null;
};

export type FinishInfo = {
  stepId: number;
  warehouse: { uuid: string; name: string };
  productStock: { uuid: string };
};

const mapStep = (row: any): IProductionOrderStepRow => ({
  ...row,
  sheetsPerUnit: Number(row.sheetsPerUnit),
  finishedQuantity:
    row.finishedQuantity != null ? Number(row.finishedQuantity) : null,
});

const mapReport = (row: any): ReportWithMachine => ({
  ...row,
  inputQuantity: Number(row.inputQuantity),
  producedQuantity: Number(row.producedQuantity),
  wasteQuantity: Number(row.wasteQuantity),
  machine: row.machineUuid
    ? { uuid: row.machineUuid, code: row.machineCode ?? null }
    : null,
});

export function toPublicReport(r: ReportWithMachine): IProductionReport {
  return {
    uuid: r.uuid,
    unit: r.unit,
    inputQuantity: r.inputQuantity,
    producedQuantity: r.producedQuantity,
    wasteQuantity: r.wasteQuantity,
    machine: r.machine,
    operator: r.operator,
    notes: r.notes ?? null,
    reportedAt: r.reportedAt,
    reportedByUser: r.reportedByUser,
    voidedAt: r.voidedAt ?? null,
    voidedByUser: r.voidedByUser ?? null,
    createdAt: r.createdAt,
  };
}

/**
 * Route tracking persistence (production_order_steps / production_order_reports
 * and the reads around them). Every method that takes a `companyId` scopes by
 * it (L-009); the `…Trx` writes run inside the tracking service's transaction,
 * which has already resolved the order inside the caller's company.
 */
export class ProductionOrderStepDAO {
  transaction<T>(body: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return db("tenant").transaction(body);
  }

  private orderSelect(knex: Knex) {
    return knex("production_orders as po")
      .join("products as pr", "pr.id", "po.productId")
      .select(
        "po.id",
        "po.uuid",
        "po.companyId",
        "po.number",
        "po.productId",
        "po.orderDataId",
        "po.routeId",
        "pr.productionRouteId as productionRouteId",
        "po.quantity",
        "po.completedAt",
        "po.voidedAt",
      );
  }

  private mapOrder(row: any): ITrackedOrderRow {
    return { ...row, quantity: Number(row.quantity) };
  }

  /** Non-legacy orders only unless asked: legacy (Procusto) orders stay out of tracking (A1-5). */
  async getOrderByUuid(
    uuid: string,
    companyId: number,
    opts: { includeLegacy?: boolean } = {},
  ): Promise<ITrackedOrderRow | null> {
    const q = this.orderSelect(db("tenant"))
      .where("po.uuid", uuid)
      .where("po.companyId", companyId);
    if (!opts.includeLegacy) q.whereNull("po.legacyId");
    const row = await q.first();
    return row ? this.mapOrder(row) : null;
  }

  async legacyIdOf(
    id: number,
    trx?: Knex.Transaction,
  ): Promise<number | null> {
    const row = await (trx ?? db("tenant"))("production_orders")
      .where({ id })
      .select("legacyId")
      .first();
    return row?.legacyId ?? null;
  }

  async productRouteId(
    productId: number,
    trx?: Knex.Transaction,
  ): Promise<number | null> {
    const row = await (trx ?? db("tenant"))("products")
      .where({ id: productId })
      .select("productionRouteId")
      .first();
    return row?.productionRouteId ?? null;
  }

  /** The PO line's sheets-per-unit snapshot, when the order has a line carrying one. */
  async lineFactorOf(
    productionOrderId: number,
    trx?: Knex.Transaction,
  ): Promise<number | null> {
    const row = await (trx ?? db("tenant"))("supplier_purchase_order_lines")
      .where({ productionOrderId })
      .whereNotNull("sheetsPerUnit")
      .select("sheetsPerUnit")
      .first();
    return row ? Number(row.sheetsPerUnit) : null;
  }

  /** The order header `GET /:uuid/steps` serves (same shape as a list row). */
  async trackingHeader(productionOrderId: number): Promise<TrackingOrderListRow> {
    const knex = db("tenant");
    const row = await knex("production_orders as po")
      .join("products as pr", "pr.id", "po.productId")
      .leftJoin("customers as cu", "cu.id", "pr.customerId")
      .where("po.id", productionOrderId)
      .select(
        "po.id",
        "po.uuid",
        "po.number",
        "po.quantity",
        "po.deliveryDate",
        "po.completedAt",
        "po.completedByUser",
        knex.raw(
          `jsonb_build_object('uuid', pr.uuid, 'code', pr.code, 'description', pr.description) as "product"`,
        ),
        knex.raw(
          `CASE WHEN cu.id IS NOT NULL THEN jsonb_build_object('uuid', cu.uuid, 'name', cu.name) END as "customer"`,
        ),
      )
      .first();
    return { ...row, quantity: Number(row.quantity), customer: row.customer ?? null };
  }

  async machineTypeUuids(ids: number[]): Promise<Map<number, string>> {
    const result = new Map<number, string>();
    if (ids.length === 0) return result;
    const rows = await db("tenant")("machine_types")
      .whereIn("id", ids)
      .select("id", "uuid");
    for (const r of rows) result.set(r.id, r.uuid);
    return result;
  }

  async getMachineId(uuid: string, companyId: number): Promise<number | null> {
    const row = await db("tenant")("machines")
      .where({ uuid, companyId })
      .select("id")
      .first();
    return row?.id ?? null;
  }

  async getOrderById(
    id: number,
    trx?: Knex.Transaction,
  ): Promise<ITrackedOrderRow | null> {
    const row = await this.orderSelect(trx ?? db("tenant"))
      .where("po.id", id)
      .first();
    return row ? this.mapOrder(row) : null;
  }

  /** `FOR UPDATE OF po` (A1-6): taken before any step state is read. */
  async lockOrderTrx(
    trx: Knex.Transaction,
    id: number,
  ): Promise<ITrackedOrderRow | null> {
    const row = await this.orderSelect(trx)
      .where("po.id", id)
      .forUpdate("po")
      .first();
    return row ? this.mapOrder(row) : null;
  }

  async stepsOf(
    productionOrderIds: number[],
    trx?: Knex.Transaction,
  ): Promise<IProductionOrderStepRow[]> {
    if (productionOrderIds.length === 0) return [];
    const rows = await (trx ?? db("tenant"))(STEPS)
      .whereIn("productionOrderId", productionOrderIds)
      .orderBy([{ column: "productionOrderId" }, { column: "number" }]);
    return rows.map(mapStep);
  }

  /** Live and voided reports of the steps, oldest first. */
  async reportsOf(
    stepIds: number[],
    opts: { liveOnly?: boolean } = {},
    trx?: Knex.Transaction,
  ): Promise<ReportWithMachine[]> {
    if (stepIds.length === 0) return [];
    const q = (trx ?? db("tenant"))(`${REPORTS} as r`)
      .leftJoin("machines as m", "m.id", "r.machineId")
      .whereIn("r.stepId", stepIds)
      .orderBy([{ column: "r.reportedAt" }, { column: "r.id" }])
      .select("r.*", "m.uuid as machineUuid", "m.code as machineCode");
    if (opts.liveOnly) q.whereNull("r.voidedAt");
    return (await q).map(mapReport);
  }

  async getReportByUuidTrx(
    trx: Knex.Transaction,
    uuid: string,
    companyId: number,
  ): Promise<IProductionReportRow | null> {
    const row = await trx(REPORTS).where({ uuid, companyId }).first();
    return row ? mapReport(row) : null;
  }

  async countReportsOfOrderTrx(
    trx: Knex.Transaction,
    productionOrderId: number,
  ): Promise<number> {
    const row = await trx(`${REPORTS} as r`)
      .join(`${STEPS} as s`, "s.id", "r.stepId")
      .where("s.productionOrderId", productionOrderId)
      .count("* as count")
      .first();
    return toCountOut(row?.count);
  }

  /**
   * The route's stages as step snapshots, in stage order (I-2). Name falls back
   * to the stage description, then `Etapa <n>` (numbered by the caller).
   */
  async stagesForSnapshot(
    routeId: number,
    trx?: Knex.Transaction,
  ): Promise<StepSnapshotInput[]> {
    const rows = await (trx ?? db("tenant"))("production_route_stages as st")
      .leftJoin("machine_types as mt", "mt.id", "st.machineTypeId")
      .where("st.routeId", routeId)
      .orderBy([{ column: "st.number" }, { column: "st.id" }])
      .select(
        "st.id as routeStageId",
        "mt.id as machineTypeId",
        "mt.name as typeName",
        "st.description as description",
        "mt.isSupplier as isSupplier",
        "mt.convertsToUnits as convertsToUnits",
      );
    return rows.map((r: any) => {
      const isSupplier = r.isSupplier === true;
      const typeName = (r.typeName ?? "").trim();
      const description = (r.description ?? "").trim();
      return {
        routeStageId: r.routeStageId,
        machineTypeId: r.machineTypeId ?? null,
        name: typeName || description,
        isSupplier,
        convertsToUnits: r.convertsToUnits === true && !isSupplier,
      };
    });
  }

  async insertStepsTrx(
    trx: Knex.Transaction,
    rows: {
      companyId: number;
      productionOrderId: number;
      number: number;
      routeStageId: number;
      machineTypeId: number | null;
      name: string;
      isSupplier: boolean;
      convertsToUnits: boolean;
      unit: StepUnit;
      sheetsPerUnit: number;
    }[],
  ): Promise<void> {
    if (rows.length) await trx(STEPS).insert(rows);
  }

  async deleteStepsTrx(
    trx: Knex.Transaction,
    productionOrderId: number,
  ): Promise<void> {
    await trx(STEPS).where({ productionOrderId }).delete();
  }

  /**
   * Conditional transition (A1-6): only a row still in `expected` changes.
   * Returns the number of rows written — 0 means someone else moved it first.
   */
  async updateStepTrx(
    trx: Knex.Transaction,
    stepId: number,
    expected: string,
    patch: Record<string, unknown>,
  ): Promise<number> {
    return trx(STEPS)
      .where({ id: stepId, status: expected })
      .update({ ...patch, updatedAt: trx.fn.now() });
  }

  async insertReportTrx(
    trx: Knex.Transaction,
    item: {
      uuid: string;
      companyId: number;
      stepId: number;
      unit: StepUnit;
      inputQuantity: number;
      producedQuantity: number;
      wasteQuantity: number;
      machineId: number | null;
      operator: string;
      notes: string | null;
      reportedAt: Date;
      reportedByUser: string;
    },
  ): Promise<void> {
    await trx(REPORTS).insert(item);
  }

  /** I-6: the one update a report ever gets. */
  async voidReportTrx(
    trx: Knex.Transaction,
    reportId: number,
    username: string,
  ): Promise<number> {
    return trx(REPORTS).where({ id: reportId }).whereNull("voidedAt").update({
      voidedAt: trx.fn.now(),
      voidedByUser: username,
      updatedAt: trx.fn.now(),
    });
  }

  /** I-11: every stock row a receipt of the order's line created, locked. */
  async lockReceiptStockTrx(
    trx: Knex.Transaction,
    productionOrderId: number,
  ): Promise<{ id: number; quantity: number }[]> {
    const rows = await trx("product_stock as ps")
      .join("supplier_receipts as r", "r.productStockId", "ps.id")
      .join("supplier_purchase_order_lines as l", "l.id", "r.lineId")
      .where("l.productionOrderId", productionOrderId)
      .orderBy("ps.id")
      .forUpdate("ps")
      .select("ps.id", "ps.quantity");
    return rows.map((r: any) => ({ id: r.id, quantity: Number(r.quantity) }));
  }

  async lockStockRowsTrx(
    trx: Knex.Transaction,
    ids: number[],
  ): Promise<Map<number, number>> {
    const result = new Map<number, number>();
    if (ids.length === 0) return result;
    const rows = await trx("product_stock")
      .whereIn("id", ids)
      .orderBy("id")
      .forUpdate()
      .select("id", "quantity");
    for (const r of rows) result.set(r.id, Number(r.quantity));
    return result;
  }

  async setStockQuantityTrx(
    trx: Knex.Transaction,
    id: number,
    quantity: number,
  ): Promise<void> {
    await trx("product_stock")
      .where({ id })
      .update({ quantity, updatedAt: trx.fn.now() });
  }

  async addStockQuantityTrx(
    trx: Knex.Transaction,
    id: number,
    delta: number,
  ): Promise<void> {
    await trx("product_stock")
      .where({ id })
      .update({
        quantity: trx.raw(`"quantity" + ?`, [delta]),
        updatedAt: trx.fn.now(),
      });
  }

  async deleteStockRowTrx(trx: Knex.Transaction, id: number): Promise<void> {
    await trx("product_stock").where({ id }).delete();
  }

  async finishInfoOf(stepIds: number[]): Promise<Map<number, FinishInfo>> {
    const result = new Map<number, FinishInfo>();
    if (stepIds.length === 0) return result;
    const rows = await db("tenant")(`${STEPS} as s`)
      .join("product_stock as ps", "ps.id", "s.finishedProductStockId")
      .join("warehouses as wh", "wh.id", "ps.warehouseId")
      .whereIn("s.id", stepIds)
      .select(
        "s.id as stepId",
        "ps.uuid as stockUuid",
        "wh.uuid as warehouseUuid",
        "wh.name as warehouseName",
      );
    for (const r of rows) {
      result.set(r.stepId, {
        stepId: r.stepId,
        warehouse: { uuid: r.warehouseUuid, name: r.warehouseName },
        productStock: { uuid: r.stockUuid },
      });
    }
    return result;
  }

  /**
   * D-31: machines of the source stage, primary first; when the stage is gone
   * or lists none, the company's machines of the step's type.
   */
  async candidateMachines(
    companyId: number,
    step: { routeStageId: number | null; machineTypeId: number | null },
  ): Promise<(ITrackingCandidateMachine & { id: number })[]> {
    const knex = db("tenant");
    if (step.routeStageId != null) {
      const rows = await knex("production_route_stage_machines as sm")
        .join("machines as m", "m.id", "sm.machineId")
        .where("sm.stageId", step.routeStageId)
        .where("m.companyId", companyId)
        .orderBy([
          { column: "sm.isPrimary", order: "desc" },
          { column: "m.id" },
        ])
        .select("m.id", "m.uuid", "m.code", "m.description", "sm.isPrimary");
      if (rows.length) {
        return rows.map((r: any) => ({
          id: r.id,
          uuid: r.uuid,
          code: r.code ?? null,
          description: r.description ?? null,
          isPrimary: r.isPrimary === true,
        }));
      }
    }
    if (step.machineTypeId == null) return [];
    const q = knex("machines as m")
      .where("m.machineTypeId", step.machineTypeId)
      .where("m.companyId", companyId)
      .select("m.id", "m.uuid", "m.code", "m.description");
    orderByColumn(q, "m.code", "asc", true);
    q.orderBy("m.id");
    return (await q).map((r: any) => ({
      id: r.id,
      uuid: r.uuid,
      code: r.code ?? null,
      description: r.description ?? null,
      isPrimary: false,
    }));
  }

  async getWarehouse(
    uuid: string,
    companyId: number,
  ): Promise<{ id: number; uuid: string; name: string } | null> {
    const row = await db("tenant")("warehouses")
      .where({ uuid, company_id: companyId })
      .select("id", "uuid", "name")
      .first();
    return row ?? null;
  }

  async getMachineTypeId(
    uuid: string,
    companyId: number,
  ): Promise<number | null> {
    const row = await db("tenant")("machine_types")
      .where({ uuid, companyId })
      .select("id")
      .first();
    return row?.id ?? null;
  }

  // ── List + summary ───────────────────────────────────────────────────────

  /** Population (A1-5): non-legacy, non-voided orders of the company. */
  private populationQuery(
    knex: Knex,
    companyId: number,
    filters: TrackingListFilters,
  ): Knex.QueryBuilder {
    const q = knex("production_orders as po")
      .join("products as pr", "pr.id", "po.productId")
      .leftJoin("customers as cu", "cu.id", "pr.customerId")
      .joinRaw(
        `LEFT JOIN LATERAL (SELECT s."machineTypeId" FROM ${STEPS} s
           WHERE s."productionOrderId" = po.id AND s.status = 'pending'
           ORDER BY s.number LIMIT 1) cur ON true`,
      )
      .where("po.companyId", companyId)
      .whereNull("po.legacyId")
      .whereNull("po.voidedAt");
    if (filters.search) {
      const pattern = `%${filters.search}%`;
      q.where((b) => {
        b.where("po.number", "ILIKE", pattern)
          .orWhere("pr.code", "ILIKE", pattern)
          .orWhere("pr.description", "ILIKE", pattern)
          .orWhere("cu.name", "ILIKE", pattern);
      });
    }
    if (filters.finished === true) q.whereNotNull("po.completedAt");
    if (filters.finished === false) q.whereNull("po.completedAt");
    if (filters.machineTypeId !== undefined) {
      q.whereNull("po.completedAt").where(
        "cur.machineTypeId",
        filters.machineTypeId,
      );
    }
    return q;
  }

  async listTrackingOrders(
    companyId: number,
    filters: TrackingListFilters,
    page: { page: number; limit: number },
    sort: { by: TrackingSortKey; order: "asc" | "desc" },
  ): Promise<{ rows: TrackingOrderListRow[]; totalCount: number }> {
    const knex = db("tenant");
    const dataQuery = this.populationQuery(knex, companyId, filters).select(
      "po.id",
      "po.uuid",
      "po.number",
      "po.quantity",
      "po.deliveryDate",
      "po.completedAt",
      "po.completedByUser",
      knex.raw(
        `jsonb_build_object('uuid', pr.uuid, 'code', pr.code, 'description', pr.description) as "product"`,
      ),
      knex.raw(
        `CASE WHEN cu.id IS NOT NULL THEN jsonb_build_object('uuid', cu.uuid, 'name', cu.name) END as "customer"`,
      ),
    );
    const dir = sort.order === "desc" ? "desc" : "asc";
    switch (sort.by) {
      case "deliveryDate":
        dataQuery.orderByRaw(`po."deliveryDate" ${dir} NULLS LAST`);
        break;
      case "customerName":
        orderByColumn(dataQuery, "cu.name", dir, true);
        break;
      case "productCode":
        orderByColumn(dataQuery, "pr.code", dir, true);
        break;
      default:
        break;
    }
    orderByColumn(
      dataQuery,
      "po.number",
      sort.by === "number" ? dir : "asc",
      true,
    );
    dataQuery.orderBy("po.id");
    dataQuery.limit(page.limit).offset((page.page - 1) * page.limit);

    const countQuery = this.populationQuery(knex, companyId, filters)
      .count("* as count")
      .first();
    const [rows, total] = await Promise.all([dataQuery, countQuery]);
    return {
      rows: rows.map((r: any) => ({
        ...r,
        quantity: Number(r.quantity),
        customer: r.customer ?? null,
      })),
      totalCount: toCountOut((total as any)?.count),
    };
  }

  async trackingSummary(
    companyId: number,
    search: string | undefined,
  ): Promise<{
    open: number;
    finished: number;
    unassigned: number;
    byMachineType: {
      uuid: string;
      name: string;
      isSupplier: boolean;
      count: number;
    }[];
  }> {
    const knex = db("tenant");
    const totals = await this.populationQuery(knex, companyId, { search })
      .leftJoin("machine_types as mt", "mt.id", "cur.machineTypeId")
      .select(
        knex.raw(`count(*) FILTER (WHERE po."completedAt" IS NULL) as open`),
        knex.raw(
          `count(*) FILTER (WHERE po."completedAt" IS NOT NULL) as finished`,
        ),
        knex.raw(
          `count(*) FILTER (WHERE po."completedAt" IS NULL AND mt.id IS NULL) as unassigned`,
        ),
      )
      .first();
    const groupsQuery = this.populationQuery(knex, companyId, { search })
      .join("machine_types as mt", "mt.id", "cur.machineTypeId")
      .whereNull("po.completedAt")
      .groupBy("mt.id", "mt.uuid", "mt.name", "mt.isSupplier")
      .select(
        "mt.uuid",
        "mt.name",
        "mt.isSupplier",
        knex.raw("count(*) as count"),
      );
    orderByColumn(groupsQuery, "mt.name", "asc", true);
    groupsQuery.orderBy("mt.id");
    const groups = await groupsQuery;
    return {
      open: toCountOut((totals as any)?.open),
      finished: toCountOut((totals as any)?.finished),
      unassigned: toCountOut((totals as any)?.unassigned),
      byMachineType: groups.map((g: any) => ({
        uuid: g.uuid,
        name: g.name,
        isSupplier: g.isSupplier === true,
        count: toCountOut(g.count),
      })),
    };
  }

  // ── Label ────────────────────────────────────────────────────────────────

  async labelSource(productionOrderId: number): Promise<any | null> {
    const knex = db("tenant");
    return (
      (await knex("production_orders as po")
        .join("products as pr", "pr.id", "po.productId")
        .leftJoin("customers as cu", "cu.id", "pr.customerId")
        .leftJoin("order_data as od", "od.id", "po.orderDataId")
        .leftJoin("delivery_locations as dl", "dl.id", "od.deliveryLocationId")
        .leftJoin("sales_orders as so", "so.orderDataId", "od.id")
        .leftJoin(
          "palletizations as pal",
          "pal.id",
          knex.raw(`COALESCE(po."palletizationId", pr."palletizationId")`),
        )
        .where("po.id", productionOrderId)
        .select(
          "po.uuid",
          "po.number",
          "po.quantity",
          "pr.uuid as productUuid",
          "pr.code as productCode",
          "pr.description as productDescription",
          "pr.labelsPerPallet",
          "pr.labelText",
          "pr.boxesPerPackage as productBoxesPerPackage",
          "pr.packagesPerPallet as productPackagesPerPallet",
          "pr.packagesPerLevel as productPackagesPerLevel",
          "pr.levelsPerPallet as productLevelsPerPallet",
          "cu.name as customerName",
          "dl.address as deliveryAddress",
          "so.id as salesOrderId",
          "so.number as salesOrderNumber",
          "so.purchaseOrder as salesOrderPurchaseOrder",
          "pal.id as palletizationId",
          "pal.uuid as palletizationUuid",
          "pal.name as palletizationName",
          "pal.boxesPerPackage",
          "pal.packagesPerLevel",
          "pal.levelsPerPallet",
          "pal.additionalPackages",
        )
        .first()) ?? null
    );
  }

  /** A2: units received on the order's supplier line; null when nothing was received. */
  async receivedUnitsOf(
    productionOrderId: number,
    companyId: number,
  ): Promise<number | null> {
    const row = await db("tenant")("supplier_receipts as r")
      .join("supplier_purchase_order_lines as l", "l.id", "r.lineId")
      .where("l.productionOrderId", productionOrderId)
      .where("l.companyId", companyId)
      .sum({ units: "r.unitQuantity" })
      .first();
    return row?.units != null ? Number(row.units) : null;
  }

  // ── Hooks from other flows ───────────────────────────────────────────────

  /**
   * D-20 / I-3: a machine type's flag changed — refresh the snapshot of every
   * pending step of that type, then re-derive the unit of every pending step of
   * the affected orders. Closed steps never change.
   */
  async rederivePendingForMachineTypeTrx(
    trx: Knex.Transaction,
    machineTypeId: number,
    convertsToUnits: boolean,
  ): Promise<void> {
    const orderIds: number[] = await trx(STEPS)
      .where({ machineTypeId, status: "pending" })
      .distinct("productionOrderId")
      .pluck("productionOrderId");
    if (orderIds.length === 0) return;
    await trx("production_orders")
      .whereIn("id", orderIds)
      .orderBy("id")
      .forUpdate()
      .select("id");
    await trx(STEPS)
      .where({ machineTypeId, status: "pending" })
      .update({
        convertsToUnits: trx.raw(`? AND NOT "isSupplier"`, [convertsToUnits]),
        updatedAt: trx.fn.now(),
      });
    await this.rederiveUnitsTrx(trx, orderIds);
  }

  /** I-3 over the pending steps of the given orders. */
  private async rederiveUnitsTrx(
    trx: Knex.Transaction,
    orderIds: number[],
  ): Promise<void> {
    await trx.raw(
      `UPDATE ${STEPS} s
          SET unit = d.unit, "updatedAt" = now()
         FROM (SELECT id,
                      CASE WHEN bool_or("convertsToUnits") OVER (PARTITION BY "productionOrderId" ORDER BY number)
                           THEN 'units' ELSE 'sheets' END AS unit
                 FROM ${STEPS}
                WHERE "productionOrderId" = ANY(?)) d
        WHERE s.id = d.id AND s.status = 'pending' AND s.unit <> d.unit`,
      [orderIds],
    );
  }

  /**
   * After a void reopens a step: every pending step of the order re-reads its
   * machine type's live flag (D-20), then units are re-derived (I-3).
   */
  async refreshPendingFromTypesTrx(
    trx: Knex.Transaction,
    productionOrderId: number,
  ): Promise<void> {
    await trx.raw(
      `UPDATE ${STEPS} s
          SET "convertsToUnits" = mt."convertsToUnits" AND NOT s."isSupplier", "updatedAt" = now()
         FROM machine_types mt
        WHERE mt.id = s."machineTypeId" AND s."productionOrderId" = ? AND s.status = 'pending'
          AND s."convertsToUnits" IS DISTINCT FROM (mt."convertsToUnits" AND NOT s."isSupplier")`,
      [productionOrderId],
    );
    await this.rederiveUnitsTrx(trx, [productionOrderId]);
  }

  /**
   * A1-1: the order's PO line carries a sheets-per-unit value; every step takes
   * it while the order has no live report and no done machine step.
   */
  async applyLineFactorTrx(
    trx: Knex.Transaction,
    productionOrderId: number,
    sheetsPerUnit: number,
  ): Promise<number> {
    return trx(STEPS)
      .where({ productionOrderId })
      .whereNot("sheetsPerUnit", sheetsPerUnit)
      .whereNotExists(
        trx(`${STEPS} as o`)
          .select(trx.raw("1"))
          .where("o.productionOrderId", productionOrderId)
          .where("o.status", "done")
          .where("o.isSupplier", false),
      )
      .whereNotExists(
        trx(`${REPORTS} as r`)
          .join(`${STEPS} as rs`, "rs.id", "r.stepId")
          .select(trx.raw("1"))
          .where("rs.productionOrderId", productionOrderId)
          .whereNull("r.voidedAt"),
      )
      .update({ sheetsPerUnit, updatedAt: trx.fn.now() });
  }

  /** A1-3: non-voided orders with steps, none pending, not completed. */
  async finishedRouteOrderIds(companyId: number): Promise<number[]> {
    return db("tenant")("production_orders as po")
      .where("po.companyId", companyId)
      .whereNull("po.voidedAt")
      .whereNull("po.completedAt")
      .whereExists(
        db("tenant")(`${STEPS} as s`)
          .select(db("tenant").raw("1"))
          .whereRaw(`s."productionOrderId" = po.id`),
      )
      .whereNotExists(
        db("tenant")(`${STEPS} as s`)
          .select(db("tenant").raw("1"))
          .whereRaw(`s."productionOrderId" = po.id`)
          .where("s.status", "pending"),
      )
      .orderBy("po.id")
      .pluck("po.id");
  }
}

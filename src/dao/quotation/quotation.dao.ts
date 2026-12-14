import { Request } from "express";
import type { Knex } from "knex";
import { db } from "../../database/registry";
import { IDataPaginator } from "../../database/d.types";
import {
  IQuotation,
  IQuotationRow,
  IQuotationSpec,
  IQuotationWrite,
  QUOTATION_SPEC_NUMBER_KEYS,
  QUOTATION_SPEC_TEXT_KEYS,
  QUOTATION_STATUSES,
} from "../../interfaces/quotation/quotation.interfaces";
import {
  CostingInputs,
  computeCosting,
} from "../../services/quote-costing/quote-costing.resolver";
import { QuoteCostingRuleError } from "../../services/quote-costing/quote-costing.errors";
import { todayInBuenosAires } from "../../utils/buenosAiresDay";
import { CostingWrite, QuotationCostingDAO } from "./quotation-costing.dao";
import { toNumberOut } from "../../utils/numbers";
import {
  buildCountQuery,
  buildQuery,
  createQueryConfig,
  parseQueryParams,
  type FilterConfigs,
  type ParsedQuery,
  type QueryBuilderConfig,
  type SortConfigs,
} from "../../utils/queryBuilder";
import { applyCompanyScope } from "../../utils/daoScope";
import {
  assertUuidParam,
  FilterValidationError,
  parseEnumParam,
  parseTriStateParam,
} from "../../utils/query-params";
import { CoreClient } from "../../services/core-client.service";
import { CodeGeneratorService } from "../../services/code-generator.service";
import { OrderDeliveryService } from "../../services/order-delivery.service";
import { IDeliveryRow } from "../../interfaces/order-delivery/order-delivery.interfaces";

/** `code_sequences.scope` for the quotation counter (D-8). */
export const QUOTATION_SCOPE = "quotation";

const TABLE = "quotations";

const QUOTATION_FILTERS: FilterConfigs = {
  status: { column: "status", operator: "=" },
};

const QUOTATION_SORTING: SortConfigs = {
  number: { column: "number" },
  createdAt: { column: "createdAt" },
  deliveryDate: { column: "deliveryDate" },
  quantity: { column: "quantity" },
  price: { column: "price" },
  status: { column: "status" },
  // Joined sorts are valid on the data query only; the count query has no sort.
  customerName: { table: "cust", column: "name", natural: true },
  productCode: { table: "prod", column: "code", natural: true },
};

const QUOTATION_QUERY_CONFIG: QueryBuilderConfig = createQueryConfig(TABLE, {
  filters: QUOTATION_FILTERS,
  sorting: QUOTATION_SORTING,
  defaultSort: { column: "number", order: "desc" },
});

const LIST_PARAMS = [
  "page",
  "limit",
  "sortBy",
  "sortOrder",
  "search",
  "status",
  "approved",
  "ordered",
  "customerUuid",
  "productUuid",
  // A superAdmin names the company to operate as; regular users' value is ignored.
  "companyId",
] as const;

/**
 * L-007: a query parameter or `sortBy` the endpoint does not honour is a 400,
 * never silently dropped by the query builder. Shared by the new list DAOs.
 */
export function rejectUnknownListParams(
  req: Request,
  allowed: readonly string[],
  sortKeys: readonly string[],
): void {
  for (const key of Object.keys(req.query)) {
    if (!allowed.includes(key)) {
      throw new FilterValidationError(`Unsupported query parameter: ${key}`);
    }
  }
  const sortBy = req.query.sortBy;
  if (
    typeof sortBy === "string" &&
    sortBy !== "" &&
    !sortKeys.includes(sortBy)
  ) {
    throw new FilterValidationError(
      `Cannot sort by "${sortBy}": use one of ${sortKeys.join(", ")}`,
    );
  }
}

const SCALAR_COLUMNS = [
  "quantity",
  "price",
  "deliveryDate",
  "salesUserId",
  "notes",
  "status",
  "productId",
  "productDescription",
  "modelId",
  "mandatoryRotation",
  "corrugationId",
  "productionRouteId",
  "sheetLength",
  "sheetWidth",
  "wastePct",
  "utilityPct",
  "discountPct",
  "surchargePct",
  ...QUOTATION_SPEC_NUMBER_KEYS,
  ...QUOTATION_SPEC_TEXT_KEYS,
] as const;

/** Costing columns carried by a create, beyond the legacy ones. */
const CREATE_COSTING_COLUMNS = SCALAR_COLUMNS.filter(
  (column) =>
    ![
      "quantity",
      "price",
      "deliveryDate",
      "salesUserId",
      "notes",
      "status",
      "productId",
    ].includes(column),
);

export class QuotationDAO {
  private codeGenerator = new CodeGeneratorService();
  private deliveries = new OrderDeliveryService();
  private costing = new QuotationCostingDAO();

  /** Drawn before the insert (D-8): gaps are harmless, the unique index is the backstop. */
  nextNumber(companyId: number): Promise<number> {
    return this.codeGenerator.nextValue(companyId, QUOTATION_SCOPE);
  }

  private selectWithJoins(knex: Knex) {
    return knex(TABLE)
      .select(
        `${TABLE}.*`,
        knex.raw(
          `(${TABLE}."price" * ${TABLE}."quantity")::numeric(18,4) as "priceTotal"`,
        ),
        knex.raw(
          `jsonb_build_object('uuid', cust.uuid, 'name', cust.name) as "customer"`,
        ),
        knex.raw(
          `CASE WHEN prod.id IS NOT NULL THEN jsonb_build_object('uuid', prod.uuid, 'code', prod.code, 'description', prod.description, 'approved', prod."productApprovalAt" IS NOT NULL) END as "product"`,
        ),
        knex.raw(
          `CASE WHEN mdl.id IS NOT NULL THEN jsonb_build_object('uuid', mdl.uuid, 'name', COALESCE(NULLIF(mdl.description, ''), mdl.code)) END as "model"`,
        ),
        knex.raw(
          `CASE WHEN so.id IS NOT NULL THEN jsonb_build_object('uuid', so.uuid, 'number', so.number) END as "salesOrder"`,
        ),
      )
      .join("customers as cust", `${TABLE}.customerId`, "cust.id")
      .leftJoin("products as prod", `${TABLE}.productId`, "prod.id")
      .leftJoin("models as mdl", `${TABLE}.modelId`, "mdl.id")
      .leftJoin("sales_orders as so", `${TABLE}.salesOrderId`, "so.id");
  }

  async create(
    item: IQuotationWrite & { number: number; uuid: string },
    deliveries?: IDeliveryRow[],
    costing?: CostingWrite,
  ): Promise<string> {
    return db("tenant").transaction(async (trx) => {
      const [row] = await trx(TABLE)
        .insert({
          uuid: item.uuid,
          companyId: item.companyId,
          number: item.number,
          customerId: item.customerId,
          productId: item.productId ?? null,
          ...this.costingColumns(item),
          // Placeholders of a costed quote: `apply` overwrites them with the selected proposal's mirror.
          quantity: item.quantity ?? costing?.proposals?.[0]?.quantity,
          price: item.price ?? 0,
          deliveryDate: item.deliveryDate ?? null,
          salesUserId: item.salesUserId ?? null,
          notes: item.notes ?? null,
          status: item.status ?? "draft",
          createdByUser: item.createdByUser ?? null,
        })
        .returning(["id", "uuid"]);
      if (deliveries !== undefined) {
        await this.deliveries.replaceTrx(
          trx,
          { column: "quotationId", id: row.id },
          item.companyId!,
          deliveries,
        );
      }
      if (costing) await this.costing.apply(trx, row.id, costing);
      return row.uuid as string;
    });
  }

  /** The costing and spec columns present on `item`, as insert values. */
  private costingColumns(item: IQuotationWrite): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const key of CREATE_COSTING_COLUMNS) {
      if (item[key] !== undefined) out[key] = item[key];
    }
    return out;
  }

  /** Detail view: the list row plus spec, costing, inks and proposals. `cost` only with `includeCosts` (I-12). */
  async getByUuid(
    uuid: string,
    companyId: number,
    includeCosts = false,
  ): Promise<IQuotation | null> {
    const knex = db("tenant");
    const query = this.selectWithJoins(knex).where(`${TABLE}.uuid`, uuid);
    applyCompanyScope(query, TABLE, companyId);
    const row = await query.first();
    if (!row) return null;
    const [mapped] = await this.mapRows([row]);
    return {
      ...mapped,
      productDescription: row.productDescription ?? null,
      spec: this.specOf(row),
      ...(await this.costing.loadDetail(knex, row, includeCosts)),
    };
  }

  private specOf(row: any): IQuotationSpec {
    const spec: Record<string, unknown> = {
      model: row.model ?? null,
      mandatoryRotation: row.mandatoryRotation === true,
    };
    for (const key of QUOTATION_SPEC_NUMBER_KEYS) {
      spec[key] = row[key] === null ? null : Number(row[key]);
    }
    for (const key of QUOTATION_SPEC_TEXT_KEYS) spec[key] = row[key] ?? null;
    return spec as IQuotationSpec;
  }

  /** The stored row with its numeric ids, company-scoped — for controller logic only. */
  async getRowByUuid(
    uuid: string,
    companyId: number,
    trx?: Knex.Transaction,
  ): Promise<IQuotationRow | null> {
    const query = (trx ?? db("tenant"))(TABLE).where(`${TABLE}.uuid`, uuid);
    applyCompanyScope(query, TABLE, companyId);
    const row = await query.first();
    if (!row) return null;
    return {
      ...row,
      quantity: Number(row.quantity),
      price: Number(row.price),
    };
  }

  /**
   * One transaction, quotation row locked first (I-9): scalar columns, then
   * deliveries, then the costing layer, which recalculates at today's tariffs
   * whenever the quote ends up with proposals (I-7).
   */
  async update(
    id: number,
    patch: IQuotationWrite,
    deliveries?: { companyId: number; rows: IDeliveryRow[] },
    costing?: CostingWrite,
  ): Promise<void> {
    await db("tenant").transaction(async (trx) => {
      const locked = await trx(TABLE)
        .where("id", id)
        .forUpdate()
        .select("salesOrderId")
        .first();
      if (locked && locked.salesOrderId !== null) {
        throw new QuoteCostingRuleError(
          409,
          "QUOTATION_ORDERED",
          "The quotation already generated an order",
        );
      }
      const data: Record<string, unknown> = {};
      for (const key of SCALAR_COLUMNS) {
        if (patch[key] !== undefined) data[key] = patch[key];
      }
      data.updatedAt = trx.fn.now();
      await trx(TABLE).where("id", id).update(data);
      if (deliveries) {
        await this.deliveries.replaceTrx(
          trx,
          { column: "quotationId", id },
          deliveries.companyId,
          deliveries.rows,
        );
      }
      if (costing) await this.costing.apply(trx, id, costing);
    });
  }

  async setApproval(
    id: number,
    approved: boolean,
    username: string | null,
  ): Promise<void> {
    const knex = db("tenant");
    await knex(TABLE)
      .where("id", id)
      .update({
        approvedAt: approved ? knex.fn.now() : null,
        approvedByUser: approved ? username : null,
        updatedAt: knex.fn.now(),
      });
  }

  async delete(id: number): Promise<boolean> {
    return (await db("tenant")(TABLE).where("id", id).delete()) > 0;
  }

  /** Resolves both references inside the company; `null` names the one that is missing. A quote may have no product (I-16). */
  async resolveReferences(
    companyId: number,
    customerUuid: string,
    productUuid: string | null | undefined,
  ): Promise<
    | { ok: true; customerId: number; productId: number | null }
    | { ok: false; missing: "customer" | "product" | "pairing" }
  > {
    const knex = db("tenant");
    const customer = await knex("customers")
      .where({ uuid: customerUuid, companyId })
      .select("id")
      .first();
    if (!customer) return { ok: false, missing: "customer" };
    if (!productUuid) {
      return { ok: true, customerId: customer.id, productId: null };
    }
    const product = await knex("products")
      .where({ uuid: productUuid, companyId })
      .select("id", "customerId")
      .first();
    if (!product) return { ok: false, missing: "product" };
    if (product.customerId !== customer.id)
      return { ok: false, missing: "pairing" };
    return { ok: true, customerId: customer.id, productId: product.id };
  }

  async productIdByUuid(
    uuid: string,
    companyId: number,
  ): Promise<number | null> {
    const row = await db("tenant")("products")
      .where({ uuid, companyId })
      .select("id")
      .first();
    return row?.id ?? null;
  }

  /** What `POST /:uuid/product` copies from the quote, with every reference as a uuid. */
  async getProductSource(id: number): Promise<{
    customerUuid: string;
    modelUuid: string | null;
    corrugationUuid: string | null;
    productionRouteUuid: string | null;
    inkCount: number;
  }> {
    const knex = db("tenant");
    const row = await knex(TABLE)
      .leftJoin("customers as cust", `${TABLE}.customerId`, "cust.id")
      .leftJoin("models as mdl", `${TABLE}.modelId`, "mdl.id")
      .leftJoin("corrugations as cor", `${TABLE}.corrugationId`, "cor.id")
      .leftJoin(
        "production_routes as pr",
        `${TABLE}.productionRouteId`,
        "pr.id",
      )
      .where(`${TABLE}.id`, id)
      .select(
        "cust.uuid as customerUuid",
        "mdl.uuid as modelUuid",
        "cor.uuid as corrugationUuid",
        "pr.uuid as productionRouteUuid",
      )
      .first();
    const inks = await knex("quotation_inks")
      .where({ quotationId: id })
      .count("* as count")
      .first();
    return { ...row, inkCount: Number(inks?.count ?? 0) };
  }

  /**
   * I-9/I-18: row lock before the product is created. A mutating request is
   * one transaction (audit-context), so the lock holds until the answer and a
   * product created here rolls back with the request when anything after it
   * answers >= 400 — no cleanup path (D-32).
   */
  async lockForProductLink(id: number): Promise<void> {
    const locked = await db("tenant")(TABLE)
      .where({ id })
      .forUpdate()
      .select("productId", "salesOrderId")
      .first();
    if (locked.salesOrderId !== null) {
      throw new QuoteCostingRuleError(
        409,
        "QUOTATION_ORDERED",
        "The quotation already generated an order",
      );
    }
    if (locked.productId !== null) {
      throw new QuoteCostingRuleError(
        409,
        "QUOTATION_HAS_PRODUCT",
        "The quotation already has a product",
      );
    }
  }

  async setProduct(id: number, productId: number): Promise<void> {
    await db("tenant")(TABLE)
      .where({ id })
      .update({ productId, updatedAt: db("tenant").fn.now() });
  }

  /** Resolves every uuid a costing write names inside the company; the first miss answers `{ ok: false }`. */
  async resolveCostingRefs(
    companyId: number,
    refs: {
      modelUuid?: string | null;
      corrugationUuid?: string | null;
      productionRouteUuid?: string | null;
      colorUuids?: string[];
      zoneUuids?: string[];
    },
  ): Promise<
    | {
        ok: true;
        modelId?: number | null;
        corrugationId?: number | null;
        productionRouteId?: number | null;
        colorIds: Map<string, number>;
        zoneIds: Map<string, number>;
      }
    | { ok: false; message: string }
  > {
    const knex = db("tenant");
    const one = async (
      table: string,
      uuid: string | null | undefined,
    ): Promise<number | null | undefined | false> => {
      if (uuid === undefined) return undefined;
      if (uuid === null) return null;
      const row = await knex(table)
        .where({ uuid, companyId })
        .select("id")
        .first();
      return row ? row.id : false;
    };
    const many = async (
      table: string,
      uuids: string[] | undefined,
    ): Promise<Map<string, number> | false> => {
      const wanted = [...new Set((uuids ?? []).map((u) => u.toLowerCase()))];
      if (wanted.length === 0) return new Map();
      const rows = await knex(table)
        .whereIn("uuid", wanted)
        .where({ companyId })
        .select("id", "uuid");
      if (rows.length !== wanted.length) return false;
      return new Map(rows.map((r: any) => [r.uuid.toLowerCase(), r.id]));
    };

    const modelId = await one("models", refs.modelUuid);
    if (modelId === false) return { ok: false, message: "Model not found" };
    const corrugationId = await one("corrugations", refs.corrugationUuid);
    if (corrugationId === false) {
      return { ok: false, message: "Corrugation not found" };
    }
    const productionRouteId = await one(
      "production_routes",
      refs.productionRouteUuid,
    );
    if (productionRouteId === false) {
      return { ok: false, message: "Production route not found" };
    }
    const colorIds = await many("colors", refs.colorUuids);
    if (colorIds === false) return { ok: false, message: "Color not found" };
    const zoneIds = await many("delivery_zones", refs.zoneUuids);
    if (zoneIds === false) {
      return { ok: false, message: "Delivery zone not found" };
    }
    return {
      ok: true,
      modelId,
      corrugationId,
      productionRouteId,
      colorIds,
      zoneIds,
    };
  }

  /**
   * Preview (AC-5): the same resolution and engine as a save, nothing written.
   * Inputs the body leaves out default from the product (or the stored quote).
   */
  async preview(
    companyId: number,
    inputs: Partial<CostingInputs> & {
      productId?: number | null;
      proposals: CostingInputs["proposals"];
    },
  ) {
    const knex = db("tenant");
    const product = inputs.productId
      ? await knex("products")
          .where({ id: inputs.productId, companyId })
          .select(
            "corrugationId",
            "productionRouteId",
            "sheetLength",
            "sheetWidth",
          )
          .first()
      : null;
    const corrugationId =
      inputs.corrugationId ?? product?.corrugationId ?? null;
    const sheetLength = inputs.sheetLength ?? product?.sheetLength ?? null;
    const sheetWidth = inputs.sheetWidth ?? product?.sheetWidth ?? null;
    if (corrugationId === null || sheetLength === null || sheetWidth === null) {
      throw new QuoteCostingRuleError(
        400,
        "COSTING_INCOMPLETE",
        "Costing needs a corrugation and a sheet size on the quotation or its product",
      );
    }
    const tariffDate = todayInBuenosAires();
    const { boxesPerSheet, results } = await computeCosting(
      knex,
      companyId,
      {
        corrugationId,
        productionRouteId:
          inputs.productionRouteId ?? product?.productionRouteId ?? null,
        sheetLength: Number(sheetLength),
        sheetWidth: Number(sheetWidth),
        wastePct: inputs.wastePct ?? 0,
        utilityPct: inputs.utilityPct ?? 0,
        discountPct: inputs.discountPct ?? 0,
        surchargePct: inputs.surchargePct ?? 0,
        salesUserId: inputs.salesUserId ?? null,
        inks: inputs.inks ?? [],
        proposals: inputs.proposals,
      },
      tariffDate,
    );
    const zoneIds = inputs.proposals.flatMap((p) =>
      p.deliveryZoneId === null ? [] : [p.deliveryZoneId],
    );
    const zones: { id: number; uuid: string; code: string }[] = zoneIds.length
      ? await knex("delivery_zones")
          .whereIn("id", zoneIds)
          .select("id", "uuid", "code")
      : [];
    return { tariffDate, boxesPerSheet, results, zones };
  }

  /** Generate-order retry (D-27): the linked order and whether it already has production orders. */
  async getLinkedOrderState(salesOrderId: number): Promise<{
    uuid: string;
    number: string;
    hasProductionOrders: boolean;
  } | null> {
    const knex = db("tenant");
    const order = await knex("sales_orders")
      .where("id", salesOrderId)
      .select("uuid", "number", "orderDataId")
      .first();
    if (!order) return null;
    const generated = order.orderDataId
      ? await knex("production_orders")
          .where("orderDataId", order.orderDataId)
          .count("* as count")
          .first()
      : null;
    return {
      uuid: order.uuid,
      number: order.number,
      hasProductionOrders: Number(generated?.count ?? 0) > 0,
    };
  }

  async getCustomerSalesPersonId(
    customerId: number,
    companyId: number,
  ): Promise<number | null> {
    const row = await db("tenant")("customers")
      .where({ id: customerId, companyId })
      .select("salesPersonId")
      .first();
    return row?.salesPersonId ?? null;
  }

  /** Delivery location of the quotation's customer, inside the company. */
  async resolveDeliveryLocation(
    uuid: string,
    companyId: number,
  ): Promise<{ id: number; customerId: number } | null> {
    const row = await db("tenant")("delivery_locations")
      .where({ uuid, companyId })
      .select("id", "customerId")
      .first();
    return row ?? null;
  }

  async getAllWithFilters(
    req: Request,
    companyId: number,
  ): Promise<IDataPaginator<IQuotation>> {
    rejectUnknownListParams(req, LIST_PARAMS, Object.keys(QUOTATION_SORTING));
    const knex = db("tenant");
    const parsedQuery: ParsedQuery = parseQueryParams(req);
    delete parsedQuery.filters.companyId;

    parseEnumParam("status", parsedQuery.filters.status, QUOTATION_STATUSES);
    const approved = this.takeTriState(parsedQuery, "approved");
    const ordered = this.takeTriState(parsedQuery, "ordered");
    const customerId = await this.takeUuidFilter(
      parsedQuery,
      "customerUuid",
      "customers",
      companyId,
    );
    const productId = await this.takeUuidFilter(
      parsedQuery,
      "productUuid",
      "products",
      companyId,
    );
    const search = parsedQuery.search?.trim();
    delete parsedQuery.search;

    const applyExtra = (q: Knex.QueryBuilder): Knex.QueryBuilder => {
      applyCompanyScope(q, TABLE, companyId);
      if (customerId !== undefined) q.where(`${TABLE}.customerId`, customerId);
      if (productId !== undefined) q.where(`${TABLE}.productId`, productId);
      if (approved === true) q.whereNotNull(`${TABLE}.approvedAt`);
      else if (approved === false) q.whereNull(`${TABLE}.approvedAt`);
      if (ordered === true) q.whereNotNull(`${TABLE}.salesOrderId`);
      else if (ordered === false) q.whereNull(`${TABLE}.salesOrderId`);
      if (search) {
        const pattern = `%${search}%`;
        q.where((b) => {
          b.whereRaw(`${TABLE}."number"::text ILIKE ?`, [pattern])
            .orWhereExists(
              knex("customers")
                .select(knex.raw("1"))
                .whereRaw(`customers.id = ${TABLE}."customerId"`)
                .andWhere("customers.name", "ILIKE", pattern),
            )
            .orWhereExists(
              knex("products")
                .select(knex.raw("1"))
                .whereRaw(`products.id = ${TABLE}."productId"`)
                .andWhere((p) =>
                  p
                    .where("products.code", "ILIKE", pattern)
                    .orWhere("products.description", "ILIKE", pattern),
                ),
            )
            .orWhere(`${TABLE}.productDescription`, "ILIKE", pattern);
        });
      }
      return q;
    };

    const dataQuery = applyExtra(this.selectWithJoins(knex));
    // Product-less quotes sort last in both directions.
    if (parsedQuery.sortBy === "productCode") {
      dataQuery.orderByRaw("prod.code IS NULL");
    }
    buildQuery(dataQuery, parsedQuery, QUOTATION_QUERY_CONFIG);
    const countQuery = applyExtra(knex(TABLE));
    buildCountQuery(countQuery, parsedQuery, QUOTATION_QUERY_CONFIG);

    const [rows, totalResult] = await Promise.all([
      dataQuery,
      countQuery.count("* as count").first(),
    ]);
    const totalCount = parseInt(totalResult?.count as string) || 0;

    return {
      success: true,
      data: await this.mapRows(rows),
      page: parsedQuery.page,
      limit: parsedQuery.limit,
      count: rows.length,
      totalCount,
      totalPages: Math.ceil(totalCount / parsedQuery.limit),
    };
  }

  private takeTriState(
    parsedQuery: ParsedQuery,
    name: string,
  ): boolean | undefined {
    const value = parseTriStateParam(name, parsedQuery.filters[name]);
    delete parsedQuery.filters[name];
    return value;
  }

  /** `-1` (matches nothing) for a uuid outside the company — never an unfiltered 200. */
  private async takeUuidFilter(
    parsedQuery: ParsedQuery,
    name: string,
    table: "customers" | "products",
    companyId: number,
  ): Promise<number | undefined> {
    const uuid = assertUuidParam(name, parsedQuery.filters[name]);
    delete parsedQuery.filters[name];
    if (!uuid) return undefined;
    const row = await db("tenant")(table)
      .where({ uuid, companyId })
      .select("id")
      .first();
    return row?.id ?? -1;
  }

  private async mapRows(rows: any[]): Promise<IQuotation[]> {
    const ids = [
      ...new Set(
        rows.map((r) => r.salesUserId).filter((x): x is number => x != null),
      ),
    ];
    const users = new Map(
      (await CoreClient.usersByIds(ids)).map((u) => [u.id, u]),
    );
    const summaries = await this.deliveries.summaries(
      "quotationId",
      rows.map((r) => ({ id: r.id, quantity: Number(r.quantity) })),
    );
    return rows.map((row) => {
      const user = row.salesUserId != null ? users.get(row.salesUserId) : null;
      const quantity = Number(row.quantity);
      return {
        uuid: row.uuid,
        number: row.number,
        customer: row.customer,
        product: row.product,
        quantity,
        price: Number(row.price),
        priceTotal: toNumberOut(row.priceTotal) ?? 0,
        deliveryDate: row.deliveryDate ?? null,
        salesUser: user
          ? {
              uuid: user.uuid,
              name: `${user.firstName} ${user.lastName}`.trim(),
            }
          : null,
        notes: row.notes ?? null,
        status: row.status,
        approved: row.approvedAt != null,
        approvedAt: row.approvedAt ?? null,
        approvedByUser: row.approvedByUser ?? null,
        ordered: row.salesOrderId != null,
        salesOrder: row.salesOrder ?? null,
        createdByUser: row.createdByUser ?? null,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        ...summaries.get(row.id)!,
      };
    });
  }
}

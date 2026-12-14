/**
 * Quotation DTOs (terminadora-order-flow model.md §Quotations). Like the other
 * hand-validated DTOs they THROW from `build()`; the controller turns a throw
 * into a 400. Server-owned keys are rejected, never silently dropped (L-007).
 */
import {
  FREIGHT_TYPES,
  FreightType,
  QUOTATION_SPEC_NUMBER_KEYS,
  QUOTATION_SPEC_TEXT_KEYS,
  QUOTATION_STATUSES,
  TRUCK_TYPES,
  TruckType,
} from "../../../interfaces/quotation/quotation.interfaces";
import { QuoteCostingRuleError } from "../../../services/quote-costing/quote-costing.errors";
import { IDeliveryInput } from "../../../interfaces/order-delivery/order-delivery.interfaces";
import { OrderDeliveryService } from "../../../services/order-delivery.service";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SERVER_OWNED_KEYS = [
  "number",
  "approved",
  "approvedAt",
  "approvedByUser",
  "ordered",
  "priceTotal",
  "salesOrder",
  "salesOrderId",
  "salesOrderUuid",
  "createdByUser",
] as const;

function rejectServerOwned(body: Record<string, unknown>): void {
  for (const key of SERVER_OWNED_KEYS) {
    if (key in body) throw new Error(`${key} is server-owned`);
  }
}

function uuidField(value: unknown, name: string): string {
  if (typeof value !== "string" || !UUID_PATTERN.test(value.trim())) {
    throw new Error(`${name} must be a uuid`);
  }
  return value.trim();
}

function numberField(value: unknown, name: string): number {
  const parsed =
    typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof parsed !== "number" || !Number.isFinite(parsed)) {
    throw new Error(`${name} must be a number`);
  }
  return parsed;
}

function isoDateField(value: unknown, name: string): string {
  if (typeof value !== "string" || Number.isNaN(new Date(value).getTime())) {
    throw new Error(`${name} must be an ISO date`);
  }
  return value;
}

function nullableText(value: unknown, name: string): string | null {
  if (value === null || value === "") return null;
  if (typeof value !== "string") throw new Error(`${name} must be text`);
  return value;
}

const MAX_PROPOSALS = 4;

const badRequest = (code: string, message: string): QuoteCostingRuleError =>
  new QuoteCostingRuleError(400, code, message);

function nullableNumber(value: unknown, name: string): number | null {
  return value === null ? null : numberField(value, name);
}

function rangedNumber(
  value: unknown,
  name: string,
  min: number,
  max: number | null,
  maxInclusive: boolean,
): number {
  const parsed = numberField(value, name);
  if (
    parsed < min ||
    (max !== null && (maxInclusive ? parsed > max : parsed >= max))
  ) {
    throw new Error(
      max === null
        ? `${name} must be ${min} or greater`
        : `${name} must be between ${min} and ${max}${maxInclusive ? "" : " (exclusive)"}`,
    );
  }
  return parsed;
}

export interface IInkInput {
  colorUuid: string;
  coveragePct: number;
}

export interface IProposalInput {
  uuid?: string;
  quantity: number;
  freightType: FreightType;
  deliveryZoneUuid: string | null;
  truckType: TruckType | null;
  truckSharePct: number | null;
  /** `undefined` keeps the stored value of a matched proposal; `null` clears it. */
  typedPrice?: number | null;
  isSelected: boolean;
}

function parseInks(raw: unknown): IInkInput[] {
  if (!Array.isArray(raw)) throw new Error("inks must be an array");
  return raw.map((item, index) => {
    const at = `inks[${index}]`;
    if (!item || typeof item !== "object") {
      throw new Error(`${at} must be an object`);
    }
    const ink = item as Record<string, unknown>;
    return {
      colorUuid: uuidField(ink.colorUuid, `${at}.colorUuid`),
      coveragePct:
        ink.coveragePct === undefined
          ? 100
          : rangedNumber(ink.coveragePct, `${at}.coveragePct`, 0, 100, true),
    };
  });
}

function parseProposals(raw: unknown): IProposalInput[] {
  if (!Array.isArray(raw)) throw new Error("proposals must be an array");
  if (raw.length > MAX_PROPOSALS) {
    throw badRequest(
      "PROPOSALS_LIMIT",
      `proposals accepts at most ${MAX_PROPOSALS} rows`,
    );
  }
  const parsed = raw.map((item, index): IProposalInput => {
    const at = `proposals[${index}]`;
    if (!item || typeof item !== "object") {
      throw new Error(`${at} must be an object`);
    }
    const p = item as Record<string, unknown>;
    const quantity = numberField(p.quantity, `${at}.quantity`);
    if (quantity <= 0)
      throw new Error(`${at}.quantity must be greater than zero`);
    if (!(FREIGHT_TYPES as readonly unknown[]).includes(p.freightType)) {
      throw new Error(
        `${at}.freightType must be one of ${FREIGHT_TYPES.join(", ")}`,
      );
    }
    const freightType = p.freightType as FreightType;
    let deliveryZoneUuid: string | null = null;
    let truckType: TruckType | null = null;
    let truckSharePct: number | null = null;
    if (freightType === "quoted") {
      if (
        p.deliveryZoneUuid == null ||
        p.truckType == null ||
        p.truckSharePct == null
      ) {
        throw badRequest(
          "FREIGHT_INCOMPLETE",
          `${at}: a quoted freight needs deliveryZoneUuid, truckType and truckSharePct`,
        );
      }
      deliveryZoneUuid = uuidField(
        p.deliveryZoneUuid,
        `${at}.deliveryZoneUuid`,
      );
      if (!(TRUCK_TYPES as readonly unknown[]).includes(p.truckType)) {
        throw new Error(
          `${at}.truckType must be one of ${TRUCK_TYPES.join(", ")}`,
        );
      }
      truckType = p.truckType as TruckType;
      truckSharePct = rangedNumber(
        p.truckSharePct,
        `${at}.truckSharePct`,
        0,
        null,
        true,
      );
    }
    if (p.isSelected !== undefined && typeof p.isSelected !== "boolean") {
      throw new Error(`${at}.isSelected must be a boolean`);
    }
    return {
      ...(p.uuid !== undefined
        ? { uuid: uuidField(p.uuid, `${at}.uuid`) }
        : {}),
      quantity,
      freightType,
      deliveryZoneUuid,
      truckType,
      truckSharePct,
      ...(p.typedPrice !== undefined
        ? {
            typedPrice:
              p.typedPrice === null
                ? null
                : rangedNumber(p.typedPrice, `${at}.typedPrice`, 0, null, true),
          }
        : {}),
      isSelected: p.isSelected === true,
    };
  });
  if (parsed.filter((p) => p.isSelected).length > 1) {
    throw badRequest("PROPOSAL_SELECTION", "Only one proposal can be selected");
  }
  return parsed;
}

/** The keys a quote accepts only while it has no product (I-16). */
export const SPEC_BODY_KEYS = [
  "productDescription",
  "modelUuid",
  "mandatoryRotation",
  ...QUOTATION_SPEC_NUMBER_KEYS,
  ...QUOTATION_SPEC_TEXT_KEYS,
] as const;

/** Costing + box-spec members shared by create, update and preview. */
export class QuotationCostingFields {
  productDescription?: string | null;
  modelUuid?: string | null;
  mandatoryRotation?: boolean;
  spec: Record<string, number | string | null> = {};
  corrugationUuid?: string | null;
  productionRouteUuid?: string | null;
  sheetLength?: number | null;
  sheetWidth?: number | null;
  wastePct?: number;
  utilityPct?: number;
  discountPct?: number;
  surchargePct?: number;
  inks?: IInkInput[];
  proposals?: IProposalInput[];

  protected parseCosting(body: Record<string, unknown>): void {
    const has = (key: string): boolean => body[key] !== undefined;

    if (has("productDescription")) {
      this.productDescription =
        nullableText(body.productDescription, "productDescription")?.trim() ||
        null;
    }
    if (has("modelUuid")) {
      this.modelUuid =
        body.modelUuid === null ? null : uuidField(body.modelUuid, "modelUuid");
    }
    if (has("mandatoryRotation")) {
      if (typeof body.mandatoryRotation !== "boolean") {
        throw new Error("mandatoryRotation must be a boolean");
      }
      this.mandatoryRotation = body.mandatoryRotation;
    }
    for (const key of QUOTATION_SPEC_NUMBER_KEYS) {
      if (has(key)) this.spec[key] = nullableNumber(body[key], key);
    }
    for (const key of QUOTATION_SPEC_TEXT_KEYS) {
      if (has(key)) this.spec[key] = nullableText(body[key], key);
    }

    if (has("corrugationUuid")) {
      this.corrugationUuid =
        body.corrugationUuid === null
          ? null
          : uuidField(body.corrugationUuid, "corrugationUuid");
    }
    if (has("productionRouteUuid")) {
      this.productionRouteUuid =
        body.productionRouteUuid === null
          ? null
          : uuidField(body.productionRouteUuid, "productionRouteUuid");
    }
    for (const key of ["sheetLength", "sheetWidth"] as const) {
      if (!has(key)) continue;
      const value = nullableNumber(body[key], key);
      if (value !== null && value <= 0) {
        throw new Error(`${key} must be greater than zero`);
      }
      this[key] = value;
    }
    if (has("wastePct")) {
      this.wastePct = rangedNumber(body.wastePct, "wastePct", 0, 100, false);
    }
    if (has("utilityPct")) {
      this.utilityPct = rangedNumber(
        body.utilityPct,
        "utilityPct",
        0,
        null,
        true,
      );
    }
    if (has("discountPct")) {
      this.discountPct = rangedNumber(
        body.discountPct,
        "discountPct",
        0,
        100,
        true,
      );
    }
    if (has("surchargePct")) {
      this.surchargePct = rangedNumber(
        body.surchargePct,
        "surchargePct",
        0,
        null,
        true,
      );
    }
    if (has("inks")) this.inks = parseInks(body.inks);
    if (has("proposals")) this.proposals = parseProposals(body.proposals);
    if (has("boxesPerSheet")) {
      throw badRequest(
        "MIRRORED_FIELD",
        "boxesPerSheet is computed by the server",
      );
    }
  }

  /** True when the body carried any key that only a product-less quote may hold. */
  get hasSpec(): boolean {
    return (
      this.productDescription !== undefined ||
      this.modelUuid !== undefined ||
      this.mandatoryRotation !== undefined ||
      Object.keys(this.spec).length > 0
    );
  }
}

export class QuotationCreateInputDTO extends QuotationCostingFields {
  customerUuid?: string;
  productUuid?: string | null;
  quantity?: number;
  price?: number;
  deliveryDate?: string | null;
  salesUserUuid?: string | null;
  notes?: string | null;
  status?: (typeof QUOTATION_STATUSES)[number];
  deliveries?: IDeliveryInput[];

  protected readonly body: Record<string, unknown>;

  constructor(data: unknown) {
    super();
    this.body =
      data && typeof data === "object" ? (data as Record<string, unknown>) : {};
  }

  protected validate(required: boolean): void {
    const body = this.body;
    rejectServerOwned(body);
    const has = (key: string): boolean => body[key] !== undefined;

    if (required || has("customerUuid")) {
      this.customerUuid = uuidField(body.customerUuid, "customerUuid");
    }
    if (has("productUuid")) {
      this.productUuid =
        body.productUuid === null
          ? null
          : uuidField(body.productUuid, "productUuid");
    }
    this.parseCosting(body);
    // Costed quotes mirror quantity/price from the selected proposal (I-4).
    const costed = (this.proposals?.length ?? 0) > 0;
    if (costed && (has("quantity") || has("price"))) {
      throw badRequest(
        "MIRRORED_FIELD",
        "quantity and price are mirrored from the selected proposal",
      );
    }
    if (!costed && (required || has("quantity"))) {
      this.quantity = numberField(body.quantity, "quantity");
      if (this.quantity <= 0)
        throw new Error("quantity must be greater than zero");
    }
    if (!costed && (required || has("price"))) {
      this.price = numberField(body.price, "price");
      if (this.price < 0) throw new Error("price must be zero or greater");
    }
    if (required && !this.productUuid && !this.productDescription) {
      throw badRequest(
        "PRODUCT_OR_DESCRIPTION_REQUIRED",
        "A quotation needs a product or a description of the new box",
      );
    }
    if (has("deliveryDate")) {
      this.deliveryDate =
        body.deliveryDate === null
          ? null
          : isoDateField(body.deliveryDate, "deliveryDate");
    }
    if (has("salesUserUuid")) {
      this.salesUserUuid =
        body.salesUserUuid === null
          ? null
          : uuidField(body.salesUserUuid, "salesUserUuid");
    }
    if (has("deliveries")) {
      this.deliveries = OrderDeliveryService.parseInput(body.deliveries);
    }
    if (has("notes")) this.notes = nullableText(body.notes, "notes");
    if (has("status")) {
      if (!(QUOTATION_STATUSES as readonly unknown[]).includes(body.status)) {
        throw new Error(
          `status must be one of ${QUOTATION_STATUSES.join(", ")}`,
        );
      }
      this.status = body.status as (typeof QUOTATION_STATUSES)[number];
    }
  }

  public build(): this {
    this.validate(true);
    return this;
  }
}

/** Every field optional; `quantity` and `price` are still validated when present (never nullable). */
export class QuotationUpdateInputDTO extends QuotationCreateInputDTO {
  public build(): this {
    this.validate(false);
    return this;
  }
}

export class QuotationApprovalInputDTO {
  approved!: boolean;

  constructor(private readonly data: unknown) {}

  public build(): this {
    const body = (this.data ?? {}) as Record<string, unknown>;
    if (typeof body.approved !== "boolean") {
      throw new Error("approved must be a boolean");
    }
    this.approved = body.approved;
    return this;
  }
}

export class QuotationGenerateOrderInputDTO {
  deliveryDate?: string;
  purchaseOrder?: string;
  deliveryLocationUuid?: string;

  constructor(private readonly data: unknown) {}

  public build(): this {
    const body =
      this.data && typeof this.data === "object"
        ? (this.data as Record<string, unknown>)
        : {};
    if (body.deliveryDate !== undefined) {
      this.deliveryDate = isoDateField(body.deliveryDate, "deliveryDate");
    }
    if (body.purchaseOrder !== undefined) {
      if (typeof body.purchaseOrder !== "string") {
        throw new Error("purchaseOrder must be text");
      }
      this.purchaseOrder = body.purchaseOrder;
    }
    if (body.deliveryLocationUuid !== undefined) {
      this.deliveryLocationUuid = uuidField(
        body.deliveryLocationUuid,
        "deliveryLocationUuid",
      );
    }
    return this;
  }
}

/** The costing subset of the POST body; nothing is stored, so only what the engine reads is accepted (L-007). */
export class QuotationCostingPreviewInputDTO extends QuotationCostingFields {
  productUuid?: string;
  salesUserUuid?: string | null;

  constructor(private readonly data: unknown) {
    super();
  }

  public build(): this {
    const body = (
      this.data && typeof this.data === "object" ? this.data : {}
    ) as Record<string, unknown>;
    const accepted = new Set([
      "productUuid",
      "salesUserUuid",
      "corrugationUuid",
      "productionRouteUuid",
      "sheetLength",
      "sheetWidth",
      "wastePct",
      "utilityPct",
      "discountPct",
      "surchargePct",
      "inks",
      "proposals",
      "boxesPerSheet",
    ]);
    for (const key of Object.keys(body)) {
      if (!accepted.has(key)) throw new Error(`${key} is not accepted`);
    }
    if (body.productUuid !== undefined && body.productUuid !== null) {
      this.productUuid = uuidField(body.productUuid, "productUuid");
    }
    if (body.salesUserUuid !== undefined) {
      this.salesUserUuid =
        body.salesUserUuid === null
          ? null
          : uuidField(body.salesUserUuid, "salesUserUuid");
    }
    this.parseCosting(body);
    if (!this.proposals || this.proposals.length === 0) {
      throw badRequest("PROPOSALS_EMPTY", "proposals needs at least one row");
    }
    return this;
  }
}

/** `POST /:uuid/product`: the product code is typed, as in the product form (D-27). */
export class QuotationCreateProductInputDTO {
  code!: string;
  clientCode?: string | null;

  constructor(private readonly data: unknown) {}

  public build(): this {
    const body = (
      this.data && typeof this.data === "object" ? this.data : {}
    ) as Record<string, unknown>;
    for (const key of Object.keys(body)) {
      if (!["code", "clientCode"].includes(key)) {
        throw new Error(`${key} is not accepted`);
      }
    }
    if (typeof body.code !== "string" || body.code.trim() === "") {
      throw new Error("code is required");
    }
    this.code = body.code.trim();
    if (body.clientCode !== undefined) {
      this.clientCode = nullableText(body.clientCode, "clientCode");
    }
    return this;
  }
}

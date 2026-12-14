import { IDeliverySummary } from "../order-delivery/order-delivery.interfaces";
import type {
  CostLine,
  CostSnapshot,
  FreightType,
  TruckType,
} from "../../services/quote-costing/quote-costing.types";

export {
  COST_LINE_CODES,
  FREIGHT_TYPES,
  TRUCK_TYPES,
} from "../../services/quote-costing/quote-costing.types";
export type {
  CostLine,
  CostLineItem,
  CostSnapshot,
  FreightType,
  TruckType,
} from "../../services/quote-costing/quote-costing.types";

export const QUOTATION_STATUSES = [
  "draft",
  "informed",
  "accepted",
  "rejected",
] as const;
export type QuotationStatus = (typeof QUOTATION_STATUSES)[number];

/** Spec columns of a product-less quote — a subset of `ICalculableProduct`, same names as `products`. */
export const QUOTATION_SPEC_NUMBER_KEYS = [
  "boxLength",
  "boxWidth",
  "boxHeight",
  "externalLength",
  "externalWidth",
  "externalHeight",
  "flap",
  "lowerFlap",
  "upperFlap",
  "flapOverlap",
  "additionalSheetLength",
  "boxSurface",
] as const;
export const QUOTATION_SPEC_TEXT_KEYS = [
  "corrugationScoreLines",
  "printScoreLines",
] as const;
export const QUOTATION_SPEC_KEYS = [
  ...QUOTATION_SPEC_NUMBER_KEYS,
  ...QUOTATION_SPEC_TEXT_KEYS,
  "mandatoryRotation",
  "modelId",
] as const;

export type IQuotationSpec = {
  model: { uuid: string; name: string } | null;
  mandatoryRotation: boolean;
} & Record<(typeof QUOTATION_SPEC_NUMBER_KEYS)[number], number | null> &
  Record<(typeof QUOTATION_SPEC_TEXT_KEYS)[number], string | null>;

export interface IQuotationInk {
  uuid: string;
  color: { uuid: string; name: string };
  coveragePct: number;
}

export interface IQuotationProposalWarning {
  kind: "board" | "machine" | "ink" | "zone";
  subject: string;
}

export interface IQuotationProposalCost {
  unitCost: number;
  basis: CostSnapshot["basis"];
  lines: CostLine[];
  chain: CostSnapshot["chain"];
}

export interface IQuotationProposal {
  uuid?: string;
  position?: number;
  quantity: number;
  freightType: FreightType;
  deliveryZone: { uuid: string; name: string } | null;
  truckType: TruckType | null;
  truckSharePct: number | null;
  suggestedPrice: number;
  typedPrice: number | null;
  finalPrice: number;
  isSelected: boolean;
  warnings: IQuotationProposalWarning[];
  cost: IQuotationProposalCost | null;
}

export interface IQuotationCosting {
  corrugation: { uuid: string; code: string };
  productionRoute: { uuid: string; name: string } | null;
  sheetLength: number | null;
  sheetWidth: number | null;
  wastePct: number;
  utilityPct: number;
  discountPct: number;
  surchargePct: number;
  boxesPerSheet: number;
  tariffDate: string | null;
  calculatedAt: Date | null;
}

export interface IQuotation extends Partial<IDeliverySummary> {
  uuid?: string;
  number?: number;
  customer?: { uuid: string; name: string } | null;
  product?: {
    uuid: string;
    code: string;
    description: string | null;
    approved: boolean;
  } | null;
  productDescription?: string | null;
  spec?: IQuotationSpec;
  costing?: IQuotationCosting | null;
  inks?: IQuotationInk[];
  proposals?: IQuotationProposal[];
  quantity?: number;
  price?: number;
  priceTotal?: number;
  deliveryDate?: Date | null;
  salesUser?: { uuid: string; name: string } | null;
  notes?: string | null;
  status?: QuotationStatus;
  approved?: boolean;
  approvedAt?: Date | null;
  approvedByUser?: string | null;
  ordered?: boolean;
  salesOrder?: { uuid: string; number: string } | null;
  createdByUser?: string | null;
  createdAt?: Date;
  updatedAt?: Date;
}

/** The stored row with its numeric ids — internal to DAO and controller, never serialised. */
export interface IQuotationRow {
  id: number;
  uuid: string;
  companyId: number;
  customerId: number;
  productId: number | null;
  productDescription: string | null;
  modelId: number | null;
  quantity: number;
  price: number;
  deliveryDate: Date | null;
  salesUserId: number | null;
  notes: string | null;
  status: QuotationStatus;
  approvedAt: Date | null;
  approvedByUser: string | null;
  salesOrderId: number | null;
  corrugationId: number | null;
  productionRouteId: number | null;
  sheetLength: number | null;
  sheetWidth: number | null;
  wastePct: number;
  utilityPct: number;
  discountPct: number;
  surchargePct: number;
  mandatoryRotation: boolean;
}

export type IQuotationSpecWrite = Partial<
  Record<(typeof QUOTATION_SPEC_NUMBER_KEYS)[number], number | null> &
    Record<(typeof QUOTATION_SPEC_TEXT_KEYS)[number], string | null> & {
      mandatoryRotation: boolean;
      modelId: number | null;
    }
>;

export interface IQuotationWrite extends IQuotationSpecWrite {
  companyId?: number;
  customerId?: number;
  productId?: number | null;
  productDescription?: string | null;
  quantity?: number;
  price?: number;
  deliveryDate?: Date | string | null;
  salesUserId?: number | null;
  notes?: string | null;
  status?: QuotationStatus;
  createdByUser?: string | null;
  corrugationId?: number | null;
  productionRouteId?: number | null;
  sheetLength?: number | null;
  sheetWidth?: number | null;
  wastePct?: number;
  utilityPct?: number;
  discountPct?: number;
  surchargePct?: number;
}

export interface IGenerateOrderResult {
  quotation: IQuotation;
  salesOrder: { uuid: string; number: string };
  productionOrders: { uuid: string; number: string }[];
  warnings?: string[];
}

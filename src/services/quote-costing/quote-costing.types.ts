export const FREIGHT_TYPES = ["pickup", "quoted", "customer"] as const;
export type FreightType = (typeof FREIGHT_TYPES)[number];
export const TRUCK_TYPES = ["own", "contracted"] as const;
export type TruckType = (typeof TRUCK_TYPES)[number];
export const COST_LINE_CODES = [
  "board",
  "machineSetup",
  "machineRate",
  "ink",
  "freight",
] as const;
export type CostLineCode = (typeof COST_LINE_CODES)[number];

export interface TariffRef {
  uuid: string;
  validFrom: string;
}

export interface TieredTariff extends TariffRef {
  minArea1: number | null;
  minArea2: number | null;
  minArea3: number | null;
  price1: number;
  price2: number | null;
  price3: number | null;
}

export interface MachineTariff extends TieredTariff {
  setupPrice: number;
}

export interface InkTariff extends TariffRef {
  coveragePrice: number;
}

export interface ZoneTariff extends TariffRef {
  ownTruckPrice: number;
  contractedTruckPrice: number;
}

export interface CommissionTariff extends TariffRef {
  commissionPct: number;
}

export interface QuoteProposalInput {
  quantity: number;
  freightType: FreightType;
  truckType: TruckType | null;
  truckSharePct: number | null;
  zone: { subject: string; tariff: ZoneTariff | null } | null;
}

/** Everything is already resolved by the caller: tariff versions, priced machine per stage, boxes per sheet. */
export interface QuoteCostInput {
  sheetLength: number;
  sheetWidth: number;
  boxesPerSheet: number;
  wastePct: number;
  board: { subject: string; tariff: TieredTariff | null };
  stages: { subject: string; tariff: MachineTariff | null }[];
  inks: { subject: string; coveragePct: number; tariff: InkTariff | null }[];
  utilityPct: number;
  discountPct: number;
  surchargePct: number;
  commission: CommissionTariff | null;
  proposals: QuoteProposalInput[];
}

export interface CostLineItem {
  subject: string;
  tariffUuid: string | null;
  validFrom: string | null;
  tier: number | null;
  unitPrice: number;
  coveragePct?: number;
  truckType?: TruckType | null;
  sharePct?: number | null;
}

export interface CostLine {
  code: CostLineCode;
  amount: number;
  items: CostLineItem[];
}

export interface CostSnapshot {
  v: 1;
  basis: {
    sheetAreaM2: number;
    boxesPerSheet: number;
    wastePct: number;
    m2PerBox: number;
    m2PerBoxWithWaste: number;
    orderM2: number;
    orderM2WithWaste: number;
  };
  lines: CostLine[];
  chain: {
    utilityPct: number;
    afterUtility: number;
    discountPct: number;
    surchargePct: number;
    afterAdjustments: number;
    commissionPct: number;
    commissionTariffUuid: string | null;
    suggestedPrice: number;
  };
}

export interface QuoteProposalResult {
  unitCost: number;
  suggestedPrice: number;
  snapshot: CostSnapshot;
}

export const QUOTE_TARIFF_KINDS = [
  "board",
  "machine",
  "ink",
  "zone",
  "commission",
] as const;
export type QuoteTariffKind = (typeof QUOTE_TARIFF_KINDS)[number];

/** The value columns each kind owns, in response order; exactly these keys travel in `values`. */
export const TARIFF_VALUE_KEYS: Record<QuoteTariffKind, readonly string[]> = {
  board: ["minArea1", "price1", "minArea2", "price2", "minArea3", "price3"],
  machine: ["setupPrice", "price1", "minArea2", "price2", "minArea3", "price3"],
  ink: ["coveragePrice"],
  zone: ["ownTruckPrice", "contractedTruckPrice"],
  commission: ["commissionPct"],
};

/** Keys a kind may omit (the optional tiers). */
export const TARIFF_OPTIONAL_KEYS: ReadonlySet<string> = new Set([
  "minArea2",
  "price2",
  "minArea3",
  "price3",
]);

export interface IQuoteTariff {
  uuid: string;
  kind: QuoteTariffKind;
  subject: { uuid: string; name: string };
  validFrom: string;
  values: Record<string, number>;
  isCurrent: boolean;
  createdByUser: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** The stored row — internal to DAO and controller. */
export interface IQuoteTariffRow {
  id: number;
  uuid: string;
  companyId: number;
  kind: QuoteTariffKind;
  corrugationId: number | null;
  machineId: number | null;
  colorTypeId: number | null;
  deliveryZoneId: number | null;
  salesUserId: number | null;
  validFrom: string;
}

export interface IQuoteTariffWrite {
  uuid?: string;
  companyId?: number;
  kind?: QuoteTariffKind;
  subjectId?: number;
  validFrom?: string;
  values?: Record<string, number | null>;
  createdByUser?: string | null;
}

import type { Knex } from "knex";
import { calculateQuote } from "./quote-costing.engine";
import type {
  CommissionTariff,
  FreightType,
  InkTariff,
  MachineTariff,
  QuoteCostInput,
  QuoteProposalResult,
  TieredTariff,
  TruckType,
  ZoneTariff,
} from "./quote-costing.types";

export interface CostingProposalInput {
  quantity: number;
  freightType: FreightType;
  deliveryZoneId: number | null;
  truckType: TruckType | null;
  truckSharePct: number | null;
}

/** The costing inputs of a quote, references already resolved to ids inside the company. */
export interface CostingInputs {
  corrugationId: number;
  productionRouteId: number | null;
  sheetLength: number;
  sheetWidth: number;
  wastePct: number;
  utilityPct: number;
  discountPct: number;
  surchargePct: number;
  salesUserId: number | null;
  inks: { colorId: number; coveragePct: number }[];
  proposals: CostingProposalInput[];
}

export interface CostingComputation {
  boxesPerSheet: number;
  results: QuoteProposalResult[];
}

type TariffRow = Record<string, unknown> & { uuid: string; validFrom: string };
type Kind = "board" | "machine" | "ink" | "zone" | "commission";

const num = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);

/** Per subject, the version with the greatest `validFrom <= tariffDate` (I-7). */
async function latestTariffs(
  knex: Knex,
  companyId: number,
  kind: Kind,
  column: string,
  ids: readonly number[],
  tariffDate: string,
): Promise<Map<number, TariffRow>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const rows: TariffRow[] = await knex("quote_tariffs")
    .where({ companyId, kind })
    .whereIn(column, unique)
    .where("validFrom", "<=", tariffDate)
    .distinctOn(column)
    .select("*")
    .orderBy([{ column }, { column: "validFrom", order: "desc" }]);
  return new Map(rows.map((row) => [row[column] as number, row]));
}

const tiered = (row: TariffRow): TieredTariff => ({
  uuid: row.uuid,
  validFrom: row.validFrom,
  minArea1: num(row.minArea1),
  minArea2: num(row.minArea2),
  minArea3: num(row.minArea3),
  price1: num(row.price1) ?? 0,
  price2: num(row.price2),
  price3: num(row.price3),
});

const machineTariff = (row: TariffRow): MachineTariff => ({
  ...tiered(row),
  setupPrice: num(row.setupPrice) ?? 0,
});

const inkTariff = (row: TariffRow): InkTariff => ({
  uuid: row.uuid,
  validFrom: row.validFrom,
  coveragePrice: num(row.coveragePrice) ?? 0,
});

const zoneTariff = (row: TariffRow): ZoneTariff => ({
  uuid: row.uuid,
  validFrom: row.validFrom,
  ownTruckPrice: num(row.ownTruckPrice) ?? 0,
  contractedTruckPrice: num(row.contractedTruckPrice) ?? 0,
});

const commissionTariff = (row: TariffRow): CommissionTariff => ({
  uuid: row.uuid,
  validFrom: row.validFrom,
  commissionPct: num(row.commissionPct) ?? 0,
});

interface RouteStage {
  subject: string;
  machineId: number | null;
}

/** Stages in order with the machine each one is priced by: first `isPrimary` by id, else first by id. */
async function loadRouteStages(
  knex: Knex,
  routeId: number | null,
): Promise<{ stages: RouteStage[]; boxesPerSheet: number }> {
  if (routeId === null) return { stages: [], boxesPerSheet: 1 };
  const stages: {
    id: number;
    number: number;
    description: string | null;
    bocas: number | null;
  }[] = await knex("production_route_stages")
    .where({ routeId })
    .orderBy("number", "asc")
    .select("id", "number", "description", "bocas");
  const machines: {
    stageId: number;
    machineId: number;
    isPrimary: boolean;
    code: string;
  }[] = stages.length
    ? await knex("production_route_stage_machines as sm")
        .join("machines as m", "sm.machineId", "m.id")
        .whereIn(
          "sm.stageId",
          stages.map((s) => s.id),
        )
        .orderBy("sm.id", "asc")
        .select(
          "sm.stageId",
          "sm.machineId",
          "sm.isPrimary",
          knex.raw(`COALESCE(NULLIF(m.description, ''), m.code) as code`),
        )
    : [];

  let product = 1;
  const priced = stages.map((stage): RouteStage => {
    product *= stage.bocas === null ? 1 : Number(stage.bocas);
    const own = machines.filter((m) => m.stageId === stage.id);
    const machine = own.find((m) => m.isPrimary) ?? own[0];
    return machine
      ? { subject: machine.code, machineId: machine.machineId }
      : {
          subject: stage.description?.trim() || `Etapa ${stage.number}`,
          machineId: null,
        };
  });
  return { stages: priced, boxesPerSheet: product === 0 ? 1 : product };
}

/** Π COALESCE(bocas, 1) over the route's stages; 0 and "no route" count as 1 (I-15). */
export async function boxesPerSheetOfRoute(
  knex: Knex,
  routeId: number | null,
): Promise<number> {
  return (await loadRouteStages(knex, routeId)).boxesPerSheet;
}

async function resolveInput(
  knex: Knex,
  companyId: number,
  inputs: CostingInputs,
  tariffDate: string,
): Promise<{ input: QuoteCostInput; boxesPerSheet: number }> {
  const { stages, boxesPerSheet } = await loadRouteStages(
    knex,
    inputs.productionRouteId,
  );

  const corrugation = await knex("corrugations")
    .where({ id: inputs.corrugationId })
    .select("code")
    .first();
  const board = await latestTariffs(
    knex,
    companyId,
    "board",
    "corrugationId",
    [inputs.corrugationId],
    tariffDate,
  );

  const machineTariffs = await latestTariffs(
    knex,
    companyId,
    "machine",
    "machineId",
    stages.flatMap((s) => (s.machineId === null ? [] : [s.machineId])),
    tariffDate,
  );

  const colors: { id: number; colorTypeId: number | null; typeName: string }[] =
    inputs.inks.length
      ? await knex("colors as c")
          .leftJoin("color_types as ct", "c.colorTypeId", "ct.id")
          .whereIn(
            "c.id",
            inputs.inks.map((i) => i.colorId),
          )
          .select("c.id", "c.colorTypeId", "ct.name as typeName")
      : [];
  const colorById = new Map(colors.map((c) => [c.id, c]));
  const inkTariffs = await latestTariffs(
    knex,
    companyId,
    "ink",
    "colorTypeId",
    colors.flatMap((c) => (c.colorTypeId === null ? [] : [c.colorTypeId])),
    tariffDate,
  );

  const zoneIds = inputs.proposals.flatMap((p) =>
    p.freightType === "quoted" && p.deliveryZoneId !== null
      ? [p.deliveryZoneId]
      : [],
  );
  const zoneTariffs = await latestTariffs(
    knex,
    companyId,
    "zone",
    "deliveryZoneId",
    zoneIds,
    tariffDate,
  );
  const zones: { id: number; code: string }[] = zoneIds.length
    ? await knex("delivery_zones")
        .whereIn("id", [...new Set(zoneIds)])
        .select("id", "code")
    : [];
  const zoneCode = new Map(zones.map((z) => [z.id, z.code]));

  const commission =
    inputs.salesUserId === null
      ? null
      : ((
          await latestTariffs(
            knex,
            companyId,
            "commission",
            "salesUserId",
            [inputs.salesUserId],
            tariffDate,
          )
        ).get(inputs.salesUserId) ?? null);

  const boardRow = board.get(inputs.corrugationId);
  const input: QuoteCostInput = {
    sheetLength: inputs.sheetLength,
    sheetWidth: inputs.sheetWidth,
    boxesPerSheet,
    wastePct: inputs.wastePct,
    board: {
      subject: corrugation?.code ?? "",
      tariff: boardRow ? tiered(boardRow) : null,
    },
    stages: stages.map((stage) => {
      const row =
        stage.machineId === null
          ? undefined
          : machineTariffs.get(stage.machineId);
      return {
        subject: stage.subject,
        tariff: row ? machineTariff(row) : null,
      };
    }),
    inks: inputs.inks.flatMap((ink) => {
      const color = colorById.get(ink.colorId);
      if (!color || color.colorTypeId === null) return [];
      const row = inkTariffs.get(color.colorTypeId);
      return [
        {
          subject: color.typeName,
          coveragePct: ink.coveragePct,
          tariff: row ? inkTariff(row) : null,
        },
      ];
    }),
    utilityPct: inputs.utilityPct,
    discountPct: inputs.discountPct,
    surchargePct: inputs.surchargePct,
    commission: commission ? commissionTariff(commission) : null,
    proposals: inputs.proposals.map((p) => {
      const zoneId = p.freightType === "quoted" ? p.deliveryZoneId : null;
      const row = zoneId === null ? undefined : zoneTariffs.get(zoneId);
      return {
        quantity: p.quantity,
        freightType: p.freightType,
        truckType: p.truckType,
        truckSharePct: p.truckSharePct,
        zone:
          zoneId === null
            ? null
            : {
                subject: zoneCode.get(zoneId) ?? "",
                tariff: row ? zoneTariff(row) : null,
              },
      };
    }),
  };
  return { input, boxesPerSheet };
}

/** Resolves every tariff version in force at `tariffDate` and runs the engine. Reads only; callers persist. */
export async function computeCosting(
  knex: Knex,
  companyId: number,
  inputs: CostingInputs,
  tariffDate: string,
): Promise<CostingComputation> {
  const { input, boxesPerSheet } = await resolveInput(
    knex,
    companyId,
    inputs,
    tariffDate,
  );
  return { boxesPerSheet, results: calculateQuote(input) };
}

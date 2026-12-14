import golden from "../../fixtures/quote-costing/golden-corrunor.json";
import {
  calculateQuote,
  priceChain,
} from "../../../services/quote-costing/quote-costing.engine";
import {
  FreightType,
  QuoteCostInput,
  TruckType,
} from "../../../services/quote-costing/quote-costing.types";

/**
 * Parity with Procusto: 65 Corrunor proposals (2026-10-15..2026-11-01) with their inputs resolved from the
 * backup's tariffs (cotizaciones/analysis/scripts/golden.py). `port.costMatches` marks the 54 whose stored cost
 * the tariffs of the backup still explain; the other 11 were priced before an in-place tariff edit.
 */

type ProcustoTier = {
  Cantidad1: number | null;
  Precio1: number | null;
  Cantidad2: number | null;
  Precio2: number | null;
  Cantidad3: number | null;
  Precio3: number | null;
};
type Fixture = (typeof golden)[number];

const FREIGHT: Record<number, FreightType> = {
  0: "pickup",
  1: "quoted",
  2: "customer",
};
const TRUCK: Record<number, TruckType> = { 0: "own", 1: "contracted" };

function tiers(t: ProcustoTier) {
  return {
    uuid: "t",
    validFrom: "2026-11-01",
    minArea1: t.Cantidad1,
    minArea2: t.Cantidad2,
    minArea3: t.Cantidad3,
    price1: t.Precio1 ?? 0,
    price2: t.Precio2,
    price3: t.Precio3,
  };
}

function toInput(f: Fixture): QuoteCostInput {
  const product = f.stages.reduce((acc, s) => acc * (s.bocas ?? 1), 1);
  const d = f.deliveries[0];
  return {
    sheetLength: f.sheetLengthMm,
    sheetWidth: f.sheetWidthMm,
    boxesPerSheet: product === 0 ? 1 : product,
    wastePct: f.wastePct,
    board: {
      subject: String(f.boardGradeLegacyId),
      tariff: f.boardTariff ? tiers(f.boardTariff) : null,
    },
    stages: f.stages.map((s) => ({
      subject: String(s.machineLegacyId),
      tariff: s.tariff
        ? { ...tiers(s.tariff), setupPrice: s.tariff.PrecioPorPedido ?? 0 }
        : null,
    })),
    inks: f.inks.map((i) => ({
      subject: "ink",
      coveragePct: i.coveragePct,
      tariff: {
        uuid: "i",
        validFrom: "2026-11-01",
        coveragePrice: i.pricePerM2At100,
      },
    })),
    utilityPct: f.utilityPct,
    discountPct: f.discountPct,
    surchargePct: f.surchargePct,
    commission: f.commissionPct
      ? { uuid: "c", validFrom: "2026-11-01", commissionPct: f.commissionPct }
      : null,
    proposals: [
      {
        quantity: d.quantity,
        freightType: FREIGHT[d.freightType],
        truckType: d.truckType === null ? null : (TRUCK[d.truckType] ?? null),
        truckSharePct: d.truckSharePct,
        zone:
          d.zoneLegacyId === null
            ? null
            : {
                subject: String(d.zoneLegacyId),
                tariff:
                  d.zoneTruckPrice === null
                    ? null
                    : {
                        uuid: "z",
                        validFrom: "2026-11-01",
                        ownTruckPrice: d.zoneTruckPrice,
                        contractedTruckPrice: d.zoneTruckPrice,
                      },
              },
      },
    ],
  };
}

const X87_MIDPOINT = [10970];
const fixtures = golden as Fixture[];
const explained = fixtures.filter((f) => f.port.costMatches);
const untyped = fixtures.filter((f) => f.indice === null || f.indice === 100);

describe("quote costing engine — Procusto parity (Corrunor golden set)", () => {
  it("covers the expected fixtures", () => {
    expect(explained).toHaveLength(54);
    expect(untyped).toHaveLength(63);
  });

  it.each(explained.map((f) => [f.quote, f.proposal, f] as const))(
    "quote %s %s: unit cost to the cent",
    (_q, _p, f) => {
      const [res] = calculateQuote(toInput(f));
      expect(Math.abs(res.unitCost - f.expected.unitCost)).toBeLessThan(0.0005);
    },
  );

  it.each(untyped.map((f) => [f.quote, f.proposal, f] as const))(
    "quote %s %s: price chain from the stored cost",
    (_q, _p, f) => {
      const { suggestedPrice } = priceChain(
        f.expected.unitCost,
        f.utilityPct,
        f.discountPct,
        f.surchargePct,
        f.commissionPct,
      );
      // 10970: Procusto's 32-bit client rounded 121.4625… up under x87 extended precision (see roundHalfEvenDigits).
      const tolerance = X87_MIDPOINT.includes(f.quote) ? 0.0011 : 0.0005;
      expect(Math.abs(suggestedPrice - f.expected.finalPrice)).toBeLessThan(tolerance);
    },
  );

  it("lines are rounded to 3 decimals and sum to the unit cost", () => {
    const [res] = calculateQuote(toInput(explained[0]));
    for (const l of res.snapshot.lines)
      expect(Math.round(l.amount * 1000) / 1000).toBeCloseTo(l.amount, 10);
    expect(res.snapshot.lines.map((l) => l.code)).toEqual([
      "board",
      "machineSetup",
      "machineRate",
      "ink",
      "freight",
    ]);
    expect(res.snapshot.lines.reduce((a, l) => a + l.amount, 0)).toBe(
      res.unitCost,
    );
  });
});

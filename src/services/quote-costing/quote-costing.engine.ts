import { roundHalfEvenDigits } from "../corrugator/rounding";
import {
  CostLine,
  CostLineItem,
  CostSnapshot,
  MachineTariff,
  QuoteCostInput,
  QuoteProposalInput,
  QuoteProposalResult,
  TieredTariff,
} from "./quote-costing.types";

/**
 * Port of Procusto Core.Negocio.Cotizaciones.Calcular (Core 1.6.74) as Corrunor runs it: every pricing flag off,
 * only the lines whose tariffs Corrunor fills (cotizaciones/SPEC.md §4–§5, analysis/scripts/model_code.py).
 * Pure: no I/O and no clock. Operand order follows the C# source, because the lines are compared to the cent.
 */

const r3 = (x: number): number => roundHalfEvenDigits(x, 3);

/** CotizacionesCorrugado tiers: 0 below the first threshold, then the last tier whose start was reached. */
function boardTier(
  t: TieredTariff,
  orderM2: number,
): { tier: number; price: number } {
  if (t.minArea1 === null || orderM2 < t.minArea1) return { tier: 0, price: 0 };
  if (t.minArea2 === null || orderM2 < t.minArea2)
    return { tier: 1, price: t.price1 };
  if (t.minArea3 === null || orderM2 < t.minArea3)
    return { tier: 2, price: t.price2 ?? 0 };
  return { tier: 3, price: t.price3 ?? 0 };
}

/**
 * CotizacionesMaquinaPorCantidad tiers. The C# tests each tier only while the running value is still 0, so a
 * zero price falls through to the next tier even when its threshold was not reached.
 */
function machineTier(
  t: MachineTariff,
  orderM2WithWaste: number,
): { tier: number | null; price: number } {
  if ((t.minArea2 === null || orderM2WithWaste < t.minArea2) && t.price1 !== 0)
    return { tier: 1, price: t.price1 };
  if (
    (t.minArea3 === null || orderM2WithWaste < t.minArea3) &&
    (t.price2 ?? 0) !== 0
  )
    return { tier: 2, price: t.price2 ?? 0 };
  return { tier: t.price3 === null ? null : 3, price: t.price3 ?? 0 };
}

const missing = (subject: string): CostLineItem => ({
  subject,
  tariffUuid: null,
  validFrom: null,
  tier: null,
  unitPrice: 0,
});

/** Calcular.PrecioFinal with ConsiderarUtilidadSobrePrecioFinal and ConsiderarRecargosYDescuentosComoUltimoPaso off. */
export function priceChain(
  unitCost: number,
  utilityPct: number,
  discountPct: number,
  surchargePct: number,
  commissionPct: number,
): { afterUtility: number; afterAdjustments: number; suggestedPrice: number } {
  const afterUtility = r3((unitCost * utilityPct) / 100) + unitCost;
  const afterAdjustments = r3(
    afterUtility -
      r3((afterUtility * discountPct) / 100) +
      r3((afterUtility * surchargePct) / 100),
  );
  const k = commissionPct / 100;
  return {
    afterUtility,
    afterAdjustments,
    suggestedPrice: (afterAdjustments * k) / (1 - k) + afterAdjustments,
  };
}

function proposal(
  input: QuoteCostInput,
  p: QuoteProposalInput,
): QuoteProposalResult {
  const q = p.quantity;
  const a = (input.sheetLength * input.sheetWidth) / 1000000;
  const b = input.boxesPerSheet > 0 ? input.boxesPerSheet : 1;
  const w = input.wastePct;
  const ab = a / b;
  const abw = a / ((w === 100 ? 1 : 1 - w / 100) * b);
  const orderM2 = (a * q) / b;
  const orderM2WithWaste = abw * q;

  const lines: CostLine[] = [];

  const bt = input.board.tariff;
  const board = bt ? boardTier(bt, orderM2) : { tier: 0, price: 0 };
  lines.push({
    code: "board",
    amount: r3(board.price * abw),
    items: [
      bt
        ? {
            subject: input.board.subject,
            tariffUuid: bt.uuid,
            validFrom: bt.validFrom,
            tier: board.tier || null,
            unitPrice: board.price,
          }
        : missing(input.board.subject),
    ],
  });

  let setup = 0;
  let rate = 0;
  const setupItems: CostLineItem[] = [];
  const rateItems: CostLineItem[] = [];
  for (const s of input.stages) {
    if (!s.tariff) {
      setupItems.push(missing(s.subject));
      rateItems.push(missing(s.subject));
      continue;
    }
    setup += s.tariff.setupPrice;
    const t = machineTier(s.tariff, orderM2WithWaste);
    rate += t.price;
    setupItems.push({
      subject: s.subject,
      tariffUuid: s.tariff.uuid,
      validFrom: s.tariff.validFrom,
      tier: null,
      unitPrice: s.tariff.setupPrice,
    });
    rateItems.push({
      subject: s.subject,
      tariffUuid: s.tariff.uuid,
      validFrom: s.tariff.validFrom,
      tier: t.tier,
      unitPrice: t.price,
    });
  }
  lines.push({
    code: "machineSetup",
    amount: r3(setup / q),
    items: setupItems,
  });
  lines.push({ code: "machineRate", amount: r3(rate * abw), items: rateItems });

  let ink = 0;
  const inkItems: CostLineItem[] = [];
  for (const i of input.inks) {
    if (!i.tariff) {
      inkItems.push({ ...missing(i.subject), coveragePct: i.coveragePct });
      continue;
    }
    ink += (i.coveragePct / 100) * i.tariff.coveragePrice;
    inkItems.push({
      subject: i.subject,
      tariffUuid: i.tariff.uuid,
      validFrom: i.tariff.validFrom,
      tier: null,
      unitPrice: i.tariff.coveragePrice,
      coveragePct: i.coveragePct,
    });
  }
  lines.push({ code: "ink", amount: r3(ink * abw), items: inkItems });

  let freight = 0;
  const freightItems: CostLineItem[] = [];
  if (p.freightType === "quoted" && p.zone) {
    const zt = p.zone.tariff;
    if (zt) {
      const truck =
        p.truckType === "own" ? zt.ownTruckPrice : zt.contractedTruckPrice;
      freight = (truck * (p.truckSharePct ?? 0)) / 100;
      freightItems.push({
        subject: p.zone.subject,
        tariffUuid: zt.uuid,
        validFrom: zt.validFrom,
        tier: null,
        unitPrice: truck,
        truckType: p.truckType,
        sharePct: p.truckSharePct,
      });
    } else {
      freightItems.push({
        ...missing(p.zone.subject),
        truckType: p.truckType,
        sharePct: p.truckSharePct,
      });
    }
  }
  lines.push({ code: "freight", amount: r3(freight / q), items: freightItems });

  const unitCost = lines.reduce((acc, l) => acc + l.amount, 0);

  const { afterUtility, afterAdjustments, suggestedPrice } = priceChain(
    unitCost,
    input.utilityPct,
    input.discountPct,
    input.surchargePct,
    input.commission?.commissionPct ?? 0,
  );

  const snapshot: CostSnapshot = {
    v: 1,
    basis: {
      sheetAreaM2: a,
      boxesPerSheet: b,
      wastePct: w,
      m2PerBox: ab,
      m2PerBoxWithWaste: abw,
      orderM2,
      orderM2WithWaste,
    },
    lines,
    chain: {
      utilityPct: input.utilityPct,
      afterUtility,
      discountPct: input.discountPct,
      surchargePct: input.surchargePct,
      afterAdjustments,
      commissionPct: input.commission?.commissionPct ?? 0,
      commissionTariffUuid: input.commission?.uuid ?? null,
      suggestedPrice,
    },
  };
  return { unitCost, suggestedPrice, snapshot };
}

export function calculateQuote(input: QuoteCostInput): QuoteProposalResult[] {
  return input.proposals.map((p) => proposal(input, p));
}

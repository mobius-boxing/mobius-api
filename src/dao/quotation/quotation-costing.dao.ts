import { isDeepStrictEqual } from "util";
import type { Knex } from "knex";
import { v4 as uuidv4 } from "uuid";
import {
  IQuotationCosting,
  IQuotationInk,
  IQuotationProposal,
  IQuotationProposalWarning,
  CostSnapshot,
  FreightType,
  TruckType,
} from "../../interfaces/quotation/quotation.interfaces";
import {
  boxesPerSheetOfRoute,
  computeCosting,
  CostingProposalInput,
} from "../../services/quote-costing/quote-costing.resolver";
import { QuoteCostingRuleError } from "../../services/quote-costing/quote-costing.errors";
import { roundHalfEvenDigits } from "../../services/corrugator/rounding";
import { todayInBuenosAires } from "../../utils/buenosAiresDay";

/** A proposal as the write path sees it: ids resolved, `typedPrice` possibly "keep the stored one". */
export interface ProposalWrite extends CostingProposalInput {
  uuid?: string;
  /** `undefined` keeps the stored value of a matched proposal; `null` clears it. */
  typedPrice?: number | null;
  isSelected: boolean;
}

export interface InkWrite {
  colorId: number;
  coveragePct: number;
}

/** What a write asks of the costing layer; `undefined` members keep what is stored. */
export interface CostingWrite {
  inks?: InkWrite[];
  proposals?: ProposalWrite[];
}

const PROPOSALS = "quotation_proposals";
const INKS = "quotation_inks";
const POSITION_UNIQUE = "quotation_proposals_quotationid_position_unique";

const WARNING_KIND: Record<string, IQuotationProposalWarning["kind"]> = {
  board: "board",
  machineSetup: "machine",
  machineRate: "machine",
  ink: "ink",
  freight: "zone",
};

export function warningsOf(
  snapshot: CostSnapshot,
): IQuotationProposalWarning[] {
  const seen = new Set<string>();
  const warnings: IQuotationProposalWarning[] = [];
  for (const line of snapshot.lines) {
    for (const item of line.items) {
      if (item.tariffUuid !== null) continue;
      const kind = WARNING_KIND[line.code];
      const key = `${kind}:${item.subject}`;
      if (seen.has(key)) continue;
      seen.add(key);
      warnings.push({ kind, subject: item.subject });
    }
  }
  return warnings;
}

export interface ProposalViewSource {
  uuid?: string;
  position?: number;
  quantity: number;
  freightType: FreightType;
  deliveryZone: { uuid: string; name: string } | null;
  truckType: TruckType | null;
  truckSharePct: number | null;
  unitCost: number;
  suggestedPrice: number;
  typedPrice: number | null;
  isSelected: boolean;
  snapshot: CostSnapshot;
}

/** `cost` is the only member `quotations.costs.view` gates (I-12, D-15). */
export function proposalView(
  source: ProposalViewSource,
  includeCosts: boolean,
): IQuotationProposal {
  const { snapshot } = source;
  return {
    ...(source.uuid !== undefined ? { uuid: source.uuid } : {}),
    ...(source.position !== undefined ? { position: source.position } : {}),
    quantity: source.quantity,
    freightType: source.freightType,
    deliveryZone: source.deliveryZone,
    truckType: source.truckType,
    truckSharePct: source.truckSharePct,
    suggestedPrice: source.suggestedPrice,
    typedPrice: source.typedPrice,
    finalPrice: source.typedPrice ?? source.suggestedPrice,
    isSelected: source.isSelected,
    warnings: warningsOf(snapshot),
    cost: includeCosts
      ? {
          unitCost: source.unitCost,
          basis: snapshot.basis,
          lines: snapshot.lines,
          chain: snapshot.chain,
        }
      : null,
  };
}

const numOrNull = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);

export class QuotationCostingDAO {
  /**
   * Called inside the write transaction with the quotation row already locked
   * and already updated with the request's scalar columns. Replaces inks,
   * recalculates every proposal at today's tariffs (I-7), diffs the proposal
   * set in place, mirrors the selected one onto the row (I-4) and stamps
   * `tariffDate`/`calculatedAt`. A quote without proposals is left untouched.
   */
  async apply(
    trx: Knex.Transaction,
    quotationId: number,
    write: CostingWrite,
  ): Promise<void> {
    const row = await trx("quotations").where({ id: quotationId }).first();
    const existing: any[] = await trx(PROPOSALS)
      .where({ quotationId })
      .orderBy("position", "asc");

    if (write.proposals !== undefined && write.proposals.length === 0) {
      if (existing.length > 0) {
        throw new QuoteCostingRuleError(
          400,
          "PROPOSALS_EMPTY",
          "A costed quotation cannot drop all its proposals",
        );
      }
    }
    const desired = this.desiredProposals(write.proposals, existing);
    if (desired.length === 0) {
      if (write.inks !== undefined)
        await this.replaceInks(trx, row, write.inks);
      return;
    }

    const inputs = await this.effectiveInputs(trx, row, write.inks);
    const tariffDate = todayInBuenosAires();
    const { results } = await computeCosting(
      trx,
      row.companyId,
      { ...inputs, proposals: desired },
      tariffDate,
    );

    if (write.inks !== undefined) await this.replaceInks(trx, row, write.inks);
    await this.replaceProposals(trx, row, existing, desired, results);

    const selectedIndex = desired.findIndex((p) => p.isSelected);
    const chosen = desired[selectedIndex];
    const chosenResult = results[selectedIndex];
    const finalPrice = chosen.typedPrice ?? chosenResult.suggestedPrice;
    await trx("quotations")
      .where({ id: quotationId })
      .update({
        quantity: chosen.quantity,
        price: roundHalfEvenDigits(finalPrice, 4),
        corrugationId: inputs.corrugationId,
        productionRouteId: inputs.productionRouteId,
        sheetLength: inputs.sheetLength,
        sheetWidth: inputs.sheetWidth,
        tariffDate,
        calculatedAt: trx.fn.now(),
        updatedAt: trx.fn.now(),
      });
  }

  /** The proposals after this write, positions by array order; none flagged selected ⇒ position 1. */
  private desiredProposals(
    requested: ProposalWrite[] | undefined,
    existing: any[],
  ): (ProposalWrite & { typedPrice: number | null })[] {
    const source: ProposalWrite[] =
      requested && requested.length > 0
        ? requested
        : existing.map((e) => ({
            uuid: e.uuid,
            quantity: Number(e.quantity),
            freightType: e.freightType,
            deliveryZoneId: e.deliveryZoneId,
            truckType: e.truckType,
            truckSharePct: numOrNull(e.truckSharePct),
            typedPrice: numOrNull(e.typedPrice),
            isSelected: e.isSelected,
          }));
    const hasSelection = source.some((p) => p.isSelected);
    return source.map((p, index) => {
      const matched =
        p.uuid !== undefined
          ? existing.find((e) => e.uuid === p.uuid)
          : undefined;
      return {
        ...p,
        uuid: matched?.uuid,
        typedPrice:
          p.typedPrice !== undefined
            ? p.typedPrice
            : numOrNull(matched?.typedPrice),
        isSelected: hasSelection ? p.isSelected : index === 0,
      };
    });
  }

  /** The row's stored inputs, falling back to the product's recipe for what the quote never typed. */
  private async effectiveInputs(
    trx: Knex.Transaction,
    row: any,
    inks: InkWrite[] | undefined,
  ) {
    const product =
      row.productId !== null &&
      (row.corrugationId === null ||
        row.sheetLength === null ||
        row.sheetWidth === null ||
        row.productionRouteId === null)
        ? await trx("products")
            .where({ id: row.productId })
            .select(
              "corrugationId",
              "productionRouteId",
              "sheetLength",
              "sheetWidth",
            )
            .first()
        : null;
    const corrugationId = row.corrugationId ?? product?.corrugationId ?? null;
    const sheetLength = numOrNull(row.sheetLength ?? product?.sheetLength);
    const sheetWidth = numOrNull(row.sheetWidth ?? product?.sheetWidth);
    if (corrugationId === null || sheetLength === null || sheetWidth === null) {
      throw new QuoteCostingRuleError(
        400,
        "COSTING_INCOMPLETE",
        "Costing needs a corrugation and a sheet size on the quotation or its product",
      );
    }
    const storedInks: InkWrite[] =
      inks ??
      (await trx(INKS).where({ quotationId: row.id }).orderBy("position")).map(
        (i: any) => ({
          colorId: i.colorId,
          coveragePct: Number(i.coveragePct),
        }),
      );
    return {
      corrugationId: corrugationId as number,
      productionRouteId: (row.productionRouteId ??
        product?.productionRouteId ??
        null) as number | null,
      sheetLength,
      sheetWidth,
      wastePct: Number(row.wastePct),
      utilityPct: Number(row.utilityPct),
      discountPct: Number(row.discountPct),
      surchargePct: Number(row.surchargePct),
      salesUserId: row.salesUserId as number | null,
      inks: storedInks,
    };
  }

  private async replaceInks(
    trx: Knex.Transaction,
    row: any,
    inks: InkWrite[],
  ): Promise<void> {
    const existing: any[] = await trx(INKS)
      .where({ quotationId: row.id })
      .orderBy("position");
    const byPosition = new Map(existing.map((e) => [e.position, e]));
    for (const [index, ink] of inks.entries()) {
      const stored = byPosition.get(index + 1);
      if (!stored) {
        await trx(INKS).insert({
          uuid: uuidv4(),
          companyId: row.companyId,
          quotationId: row.id,
          position: index + 1,
          colorId: ink.colorId,
          coveragePct: ink.coveragePct,
        });
      } else if (
        stored.colorId !== ink.colorId ||
        Number(stored.coveragePct) !== ink.coveragePct
      ) {
        await trx(INKS).where({ id: stored.id }).update({
          colorId: ink.colorId,
          coveragePct: ink.coveragePct,
          updatedAt: trx.fn.now(),
        });
      }
    }
    await trx(INKS)
      .where({ quotationId: row.id })
      .where("position", ">", inks.length)
      .delete();
  }

  private async replaceProposals(
    trx: Knex.Transaction,
    row: any,
    existing: any[],
    desired: (ProposalWrite & { typedPrice: number | null })[],
    results: {
      unitCost: number;
      suggestedPrice: number;
      snapshot: CostSnapshot;
    }[],
  ): Promise<void> {
    await trx.raw(`SET CONSTRAINTS "${POSITION_UNIQUE}" DEFERRED`);
    const kept = new Set(desired.flatMap((p) => (p.uuid ? [p.uuid] : [])));
    const dropped = existing.filter((e) => !kept.has(e.uuid));
    if (dropped.length) {
      await trx(PROPOSALS)
        .whereIn(
          "id",
          dropped.map((d) => d.id),
        )
        .delete();
    }

    const columnsOf = (index: number) => ({
      position: index + 1,
      quantity: desired[index].quantity,
      freightType: desired[index].freightType,
      deliveryZoneId: desired[index].deliveryZoneId,
      truckType: desired[index].truckType,
      truckSharePct: desired[index].truckSharePct,
      unitCost: results[index].unitCost,
      suggestedPrice: results[index].suggestedPrice,
      typedPrice: desired[index].typedPrice,
      isSelected: desired[index].isSelected,
    });
    const changed = (index: number, stored: any): Record<string, unknown> => {
      const wanted = columnsOf(index);
      const diff: Record<string, unknown> = Object.fromEntries(
        Object.entries(wanted).filter(([key, value]) => {
          const current =
            key === "typedPrice" || key === "truckSharePct"
              ? numOrNull(stored[key])
              : stored[key];
          return current !== value;
        }),
      );
      if (!isDeepStrictEqual(stored.costSnapshot, results[index].snapshot)) {
        diff.costSnapshot = results[index].snapshot;
      }
      return diff;
    };

    // The partial unique index on isSelected is not deferrable: deselect first.
    for (const p of desired) {
      const stored = existing.find((e) => e.uuid === p.uuid);
      if (stored?.isSelected && !p.isSelected) {
        await trx(PROPOSALS)
          .where({ id: stored.id })
          .update({ isSelected: false, updatedAt: trx.fn.now() });
        stored.isSelected = false;
      }
    }
    for (const [index, p] of desired.entries()) {
      const stored = existing.find((e) => e.uuid === p.uuid);
      if (!stored) {
        await trx(PROPOSALS).insert({
          uuid: uuidv4(),
          companyId: row.companyId,
          quotationId: row.id,
          ...columnsOf(index),
          costSnapshot: results[index].snapshot,
        });
        continue;
      }
      const diff = changed(index, stored);
      if (Object.keys(diff).length > 0) {
        await trx(PROPOSALS)
          .where({ id: stored.id })
          .update({ ...diff, updatedAt: trx.fn.now() });
      }
    }
  }

  /** Spec-free costing block, inks and proposals of one quotation for the detail views. */
  async loadDetail(
    knex: Knex,
    row: any,
    includeCosts: boolean,
  ): Promise<{
    costing: IQuotationCosting | null;
    inks: IQuotationInk[];
    proposals: IQuotationProposal[];
  }> {
    const [inkRows, proposalRows] = await Promise.all([
      knex(`${INKS} as qi`)
        .join("colors as c", "qi.colorId", "c.id")
        .where("qi.quotationId", row.id)
        .orderBy("qi.position")
        .select(
          "qi.uuid",
          "qi.coveragePct",
          "c.uuid as colorUuid",
          "c.name as colorName",
        ),
      knex(`${PROPOSALS} as qp`)
        .leftJoin("delivery_zones as dz", "qp.deliveryZoneId", "dz.id")
        .where("qp.quotationId", row.id)
        .orderBy("qp.position")
        .select("qp.*", "dz.uuid as zoneUuid", "dz.code as zoneName"),
    ]);
    const proposals = proposalRows.map((p: any) =>
      proposalView(
        {
          uuid: p.uuid,
          position: p.position,
          quantity: Number(p.quantity),
          freightType: p.freightType,
          deliveryZone: p.zoneUuid
            ? { uuid: p.zoneUuid, name: p.zoneName }
            : null,
          truckType: p.truckType,
          truckSharePct: numOrNull(p.truckSharePct),
          unitCost: Number(p.unitCost),
          suggestedPrice: Number(p.suggestedPrice),
          typedPrice: numOrNull(p.typedPrice),
          isSelected: p.isSelected,
          snapshot: p.costSnapshot,
        },
        includeCosts,
      ),
    );
    const inks = inkRows.map((i: any) => ({
      uuid: i.uuid,
      color: { uuid: i.colorUuid, name: i.colorName },
      coveragePct: Number(i.coveragePct),
    }));
    if (row.corrugationId === null) return { costing: null, inks, proposals };

    const [corrugation, route, boxesPerSheet] = await Promise.all([
      knex("corrugations")
        .where({ id: row.corrugationId })
        .select("uuid", "code")
        .first(),
      row.productionRouteId === null
        ? null
        : knex("production_routes")
            .where({ id: row.productionRouteId })
            .select("uuid", "name")
            .first(),
      boxesPerSheetOfRoute(knex, row.productionRouteId),
    ]);
    return {
      inks,
      proposals,
      costing: {
        corrugation: { uuid: corrugation.uuid, code: corrugation.code },
        productionRoute: route ? { uuid: route.uuid, name: route.name } : null,
        sheetLength: numOrNull(row.sheetLength),
        sheetWidth: numOrNull(row.sheetWidth),
        wastePct: Number(row.wastePct),
        utilityPct: Number(row.utilityPct),
        discountPct: Number(row.discountPct),
        surchargePct: Number(row.surchargePct),
        boxesPerSheet,
        tariffDate: row.tariffDate ?? null,
        calculatedAt: row.calculatedAt ?? null,
      },
    };
  }
}

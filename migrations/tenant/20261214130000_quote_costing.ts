import type { Knex } from "knex";
import { up as upSchema } from "../../src/database/quote-costing-schema";

/**
 * motor-cotizacion (model.md §Persistence + A1). Expand-only: nullable or
 * defaulted columns, `quotations.productId` relaxed to nullable, three new
 * tables — the previous image reads none of it. Core mirror:
 * `migrations/core/20261214130000_quote_costing.ts`.
 */
export async function up(knex: Knex): Promise<void> {
  await upSchema(knex);
}

export async function down(): Promise<void> {
  throw new Error("roll-forward only (L-003) — restore from a dump instead");
}

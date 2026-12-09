import type { Knex } from "knex";
import { applyRouteTracking } from "../../src/database/terminadora-route-tracking-schema";

/**
 * terminadora-route-tracking (model.md §Persistence + A1). Expand-only and
 * tenant-only: `machine_types.convertsToUnits`, `production_order_steps`,
 * `production_order_reports`, and the step backfill for open orders.
 */
export async function up(knex: Knex): Promise<void> {
  await applyRouteTracking(knex);
}

export async function down(): Promise<void> {
  throw new Error("roll-forward only (L-003) — restore from a dump instead");
}

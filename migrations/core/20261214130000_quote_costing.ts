import type { Knex } from "knex";

type QuoteCostingSchema =
  typeof import("../../src/database/quote-costing-schema");

/**
 * The schema module exists in the Full API only: this file ships byte-identical
 * in the Lite repo (core contract), which never reads these tables and has no
 * copy of the module. Missing there means "Full owns this DDL"; any other load
 * failure is a real error.
 */
function loadSchema(): QuoteCostingSchema | null {
  try {
    return require("../../src/database/quote-costing-schema");
  } catch (err) {
    const failure = err as NodeJS.ErrnoException;
    if (
      failure.code === "MODULE_NOT_FOUND" &&
      String(failure.message).includes("quote-costing-schema")
    ) {
      return null;
    }
    throw err;
  }
}

const REQUIRED_TABLES = [
  "quotations",
  "production_route_stages",
  "models",
  "corrugations",
  "machines",
  "color_types",
  "colors",
  "delivery_zones",
];

/**
 * Core mirror of `migrations/tenant/20261214130000_quote_costing` for
 * databases whose business tables are still live here (shared-target locals,
 * scratch bootstraps — parked cores skip, same as the terminadora mirror).
 */
export async function up(knex: Knex): Promise<void> {
  const schema = loadSchema();
  if (!schema) {
    console.log("quote_costing: skipped — schema module is Full-only");
    return;
  }
  for (const table of REQUIRED_TABLES) {
    if (!(await knex.schema.hasTable(table))) {
      console.log(
        "quote_costing: skipped — business tables are not live in this database",
      );
      return;
    }
  }
  await schema.up(knex);
}

export async function down(): Promise<void> {
  throw new Error("roll-forward only (L-003) — restore from a dump instead");
}

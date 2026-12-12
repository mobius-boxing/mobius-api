import type { Knex } from "knex";

const COLUMNS = [
  "boxesPerPackage",
  "packagesPerPallet",
  "packagesPerLevel",
  "levelsPerPallet",
] as const;

const CHECK_NAME = "products_palletizing_positive";

/**
 * pallet-label-v2 (model.md §Persistence). Expand-only and tenant-only (no core
 * mirror, C-5 precedent): the four per-product palletizing numbers the pallet
 * label prints. Every step guards on `hasColumn` / `pg_constraint`, so a second
 * run is a no-op.
 */
export async function up(knex: Knex): Promise<void> {
  for (const column of COLUMNS) {
    if (!(await knex.schema.hasColumn("products", column))) {
      await knex.schema.alterTable("products", (t) => {
        t.integer(column).nullable();
      });
    }
  }
  const { rows } = await knex.raw(
    `SELECT 1 FROM pg_constraint WHERE conname = ?`,
    [CHECK_NAME],
  );
  if (rows.length === 0) {
    const positive = COLUMNS.map((c) => `("${c}" IS NULL OR "${c}" > 0)`).join(
      " AND ",
    );
    await knex.raw(
      `ALTER TABLE products ADD CONSTRAINT ${CHECK_NAME} CHECK (${positive})`,
    );
  }
}

export async function down(): Promise<void> {
  throw new Error("roll-forward only (L-003) — restore from a dump instead");
}

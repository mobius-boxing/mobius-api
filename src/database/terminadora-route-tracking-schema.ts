/**
 * terminadora-route-tracking schema (docs/dev/terminadora-route-tracking/model.md
 * §Persistence + Amendment A1). Tenant-only: no core mirror (A1 C-5).
 *
 * Expand-only. Every step guards on `hasColumn`/`hasTable`/`pg_constraint`, and
 * the backfill only touches production orders that have no step rows yet, so
 * running the body twice is a no-op.
 */
import type { Knex } from "knex";
import { attachAudit } from "./audit-triggers";

async function hasConstraint(knex: Knex, name: string): Promise<boolean> {
  const { rows } = await knex.raw(
    `SELECT 1 FROM pg_constraint WHERE conname = ?`,
    [name],
  );
  return rows.length > 0;
}

async function addCheck(
  knex: Knex,
  table: string,
  name: string,
  expression: string,
): Promise<void> {
  if (await hasConstraint(knex, name)) return;
  await knex.raw(
    `ALTER TABLE ${table} ADD CONSTRAINT ${name} CHECK (${expression})`,
  );
}

function idColumns(knex: Knex, table: Knex.CreateTableBuilder): void {
  table.increments("id").primary();
  table
    .uuid("uuid")
    .unique()
    .notNullable()
    .defaultTo(knex.raw("gen_random_uuid()"));
  table.integer("companyId").unsigned().notNullable();
  table.index(["companyId"]);
}

function withTimestamps(knex: Knex, table: Knex.CreateTableBuilder): void {
  table
    .timestamp("createdAt", { useTz: true })
    .notNullable()
    .defaultTo(knex.fn.now());
  table
    .timestamp("updatedAt", { useTz: true })
    .notNullable()
    .defaultTo(knex.fn.now());
}

async function addConvertsToUnits(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasColumn("machine_types", "convertsToUnits"))) {
    await knex.schema.alterTable("machine_types", (table) => {
      table.boolean("convertsToUnits").notNullable().defaultTo(false);
    });
  }
  await addCheck(
    knex,
    "machine_types",
    "machine_types_supplier_converts_check",
    `NOT ("isSupplier" AND "convertsToUnits")`,
  );
}

async function createStepsTable(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable("production_order_steps"))) {
    await knex.schema.createTable("production_order_steps", (table) => {
      idColumns(knex, table);
      table
        .integer("productionOrderId")
        .unsigned()
        .notNullable()
        .references("id")
        .inTable("production_orders")
        .onDelete("CASCADE");
      table.integer("number").notNullable();
      table
        .integer("routeStageId")
        .unsigned()
        .references("id")
        .inTable("production_route_stages")
        .onDelete("SET NULL");
      table
        .integer("machineTypeId")
        .unsigned()
        .references("id")
        .inTable("machine_types")
        .onDelete("SET NULL");
      table.text("name").notNullable();
      table.boolean("isSupplier").notNullable().defaultTo(false);
      table.boolean("convertsToUnits").notNullable().defaultTo(false);
      table.text("unit").notNullable().defaultTo("sheets");
      table
        .specificType("sheetsPerUnit", "double precision")
        .notNullable()
        .defaultTo(1);
      table.text("status").notNullable().defaultTo("pending");
      table.timestamp("closedAt", { useTz: true });
      table.text("closedByUser");
      table.text("skipReason");
      table.specificType("finishedQuantity", "double precision");
      table
        .integer("finishedProductStockId")
        .unsigned()
        .unique()
        .references("id")
        .inTable("product_stock")
        .onDelete("RESTRICT");
      table.jsonb("consumedStock");
      withTimestamps(knex, table);

      table.unique(["productionOrderId", "number"]);
      table.index(["routeStageId"]);
      table.index(["machineTypeId"]);
      table.index(["companyId", "status"]);
    });
  }
  const checks: [string, string][] = [
    ["production_order_steps_number_check", `"number" > 0`],
    ["production_order_steps_unit_check", `"unit" IN ('sheets', 'units')`],
    [
      "production_order_steps_status_check",
      `"status" IN ('pending', 'done', 'skipped')`,
    ],
    ["production_order_steps_sheetsperunit_check", `"sheetsPerUnit" > 0`],
    [
      "production_order_steps_finishedquantity_check",
      `"finishedQuantity" >= 0`,
    ],
    [
      "production_order_steps_closed_check",
      `("status" = 'pending') = ("closedAt" IS NULL)`,
    ],
    [
      "production_order_steps_skip_reason_check",
      `("status" = 'skipped') = ("skipReason" IS NOT NULL)`,
    ],
    [
      "production_order_steps_supplier_converts_check",
      `NOT ("isSupplier" AND "convertsToUnits")`,
    ],
    [
      "production_order_steps_finish_closed_check",
      `"finishedQuantity" IS NULL OR "status" <> 'pending'`,
    ],
    [
      "production_order_steps_finish_columns_check",
      `("finishedProductStockId" IS NULL AND "consumedStock" IS NULL) OR "finishedQuantity" IS NOT NULL`,
    ],
  ];
  for (const [name, expression] of checks) {
    await addCheck(knex, "production_order_steps", name, expression);
  }
}

async function createReportsTable(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable("production_order_reports"))) {
    await knex.schema.createTable("production_order_reports", (table) => {
      idColumns(knex, table);
      table
        .integer("stepId")
        .unsigned()
        .notNullable()
        .references("id")
        .inTable("production_order_steps")
        .onDelete("RESTRICT");
      table.text("unit").notNullable();
      table.specificType("inputQuantity", "double precision").notNullable();
      table.specificType("producedQuantity", "double precision").notNullable();
      table
        .specificType("wasteQuantity", "double precision")
        .notNullable()
        .defaultTo(0);
      table
        .integer("machineId")
        .unsigned()
        .references("id")
        .inTable("machines")
        .onDelete("RESTRICT");
      table.text("operator").notNullable();
      table.text("notes");
      table
        .timestamp("reportedAt", { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.text("reportedByUser").notNullable();
      table.timestamp("voidedAt", { useTz: true });
      table.text("voidedByUser");
      withTimestamps(knex, table);

      table.index(["stepId"]);
      table.index(["machineId"]);
    });
  }
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS production_order_reports_live_step_unique
       ON production_order_reports ("stepId") WHERE "voidedAt" IS NULL`,
  );
  const checks: [string, string][] = [
    ["production_order_reports_unit_check", `"unit" IN ('sheets', 'units')`],
    ["production_order_reports_input_check", `"inputQuantity" >= 0`],
    ["production_order_reports_produced_check", `"producedQuantity" >= 0`],
    ["production_order_reports_waste_check", `"wasteQuantity" >= 0`],
    [
      "production_order_reports_total_check",
      `"producedQuantity" + "wasteQuantity" > 0`,
    ],
    [
      "production_order_reports_voided_check",
      `("voidedAt" IS NULL) = ("voidedByUser" IS NULL)`,
    ],
  ];
  for (const [name, expression] of checks) {
    await addCheck(knex, "production_order_reports", name, expression);
  }
}

/**
 * D-14 backfill, A1-3/A1-4 shape: steps for every open, non-legacy order that
 * has none; step 1 is `done` when it is a supplier step and the order's PO line
 * already completed. `production_orders.completedAt` is never written here —
 * `npm run tracking:complete-finished` does that through the lifecycle path.
 * `sheetsPerUnit` takes the line's snapshot or 1: the route factor needs the
 * corrugator context builder, which a migration cannot run.
 */
async function backfillSteps(knex: Knex): Promise<void> {
  await knex.raw(`
    WITH targets AS (
      SELECT po.id, po."companyId", COALESCE(po."routeId", pr."productionRouteId") AS "routeId",
             l."completedAt" AS "lineCompletedAt", l."completedByUser" AS "lineCompletedBy",
             COALESCE(l."sheetsPerUnit", 1) AS "sheetsPerUnit"
        FROM production_orders po
        JOIN products pr ON pr.id = po."productId"
        LEFT JOIN supplier_purchase_order_lines l ON l."productionOrderId" = po.id
       WHERE po."legacyId" IS NULL AND po."voidedAt" IS NULL AND po."completedAt" IS NULL
         AND NOT EXISTS (SELECT 1 FROM production_order_steps s WHERE s."productionOrderId" = po.id)
    ),
    staged AS (
      SELECT t.id AS "productionOrderId", t."companyId", t."sheetsPerUnit",
             t."lineCompletedAt", t."lineCompletedBy",
             st.id AS "routeStageId", mt.id AS "machineTypeId",
             ROW_NUMBER() OVER (PARTITION BY t.id ORDER BY st.number, st.id) AS number,
             COALESCE(NULLIF(trim(mt.name), ''), NULLIF(trim(st.description), '')) AS "baseName",
             COALESCE(mt."isSupplier", false) AS "isSupplier",
             COALESCE(mt."convertsToUnits", false) AND NOT COALESCE(mt."isSupplier", false) AS "convertsToUnits"
        FROM targets t
        JOIN production_route_stages st ON st."routeId" = t."routeId"
        LEFT JOIN machine_types mt ON mt.id = st."machineTypeId"
    ),
    derived AS (
      SELECT s.*,
             bool_or(s."convertsToUnits") OVER (PARTITION BY s."productionOrderId" ORDER BY s.number) AS "inUnits",
             (s.number = 1 AND s."isSupplier" AND s."lineCompletedAt" IS NOT NULL) AS "closedByLine"
        FROM staged s
    )
    INSERT INTO production_order_steps
      ("companyId", "productionOrderId", number, "routeStageId", "machineTypeId", name,
       "isSupplier", "convertsToUnits", unit, "sheetsPerUnit", status, "closedAt", "closedByUser")
    SELECT d."companyId", d."productionOrderId", d.number, d."routeStageId", d."machineTypeId",
           COALESCE(d."baseName", 'Etapa ' || d.number),
           d."isSupplier", d."convertsToUnits",
           CASE WHEN d."inUnits" THEN 'units' ELSE 'sheets' END,
           d."sheetsPerUnit",
           CASE WHEN d."closedByLine" THEN 'done' ELSE 'pending' END,
           CASE WHEN d."closedByLine" THEN d."lineCompletedAt" END,
           CASE WHEN d."closedByLine" THEN d."lineCompletedBy" END
      FROM derived d
  `);
}

export async function applyRouteTracking(knex: Knex): Promise<void> {
  await addConvertsToUnits(knex);
  await createStepsTable(knex);
  await createReportsTable(knex);
  await attachAudit(knex, "production_order_steps", {
    parent: { parent: "production_orders", fk: "productionOrderId" },
  });
  await attachAudit(knex, "production_order_reports", {
    parent: {
      parent: "production_order_steps",
      fk: "stepId",
      grand: "production_orders",
      grandFk: "productionOrderId",
    },
  });
  await backfillSteps(knex);
}

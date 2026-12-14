/**
 * motor-cotizacion schema (docs/dev/motor-cotizacion/model.md §Persistence +
 * Amendment A1). Shared by the tenant migration and its core mirror (pattern:
 * `terminadora-schema.ts`).
 *
 * Expand-only, one deploy: nullable/defaulted columns on `quotations` and
 * `production_route_stages`, `productId` relaxed to nullable, three tables
 * created from scratch. Every step guards on `hasColumn`/`hasTable`/constraint
 * name so re-running the body (core mirror against a database that already has
 * it) is a no-op.
 */
import type { Knex } from "knex";
import { attachAudit } from "./audit-triggers";
import { AUDIT_REDACT } from "./audit-coverage";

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

async function addCheck(
  knex: Knex,
  table: string,
  name: string,
  expression: string,
): Promise<void> {
  const existing = await knex.raw(
    `SELECT 1 FROM pg_constraint WHERE conname = ? AND conrelid = to_regclass(?)`,
    [name, `public."${table}"`],
  );
  if (existing.rows.length > 0) return;
  await knex.raw(
    `ALTER TABLE "${table}" ADD CONSTRAINT "${name}" CHECK (${expression})`,
  );
}

const DOUBLE = "double precision";

export async function addRouteStageBocas(knex: Knex): Promise<void> {
  if (await knex.schema.hasColumn("production_route_stages", "bocas")) return;
  await knex.schema.alterTable("production_route_stages", (table) => {
    table.specificType("bocas", DOUBLE);
  });
  await addCheck(
    knex,
    "production_route_stages",
    "production_route_stages_bocas_check",
    `"bocas" IS NULL OR "bocas" >= 0`,
  );
}

const SPEC_NUMERIC_COLUMNS = [
  "boxLength",
  "boxWidth",
  "boxHeight",
  "externalLength",
  "externalWidth",
  "externalHeight",
  "flap",
  "lowerFlap",
  "upperFlap",
  "flapOverlap",
  "additionalSheetLength",
  "boxSurface",
] as const;

export async function extendQuotationsTable(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasColumn("quotations", "corrugationId"))) {
    await knex.schema.alterTable("quotations", (table) => {
      table.text("productDescription");
      table
        .integer("modelId")
        .unsigned()
        .references("id")
        .inTable("models")
        .onDelete("RESTRICT");
      for (const column of SPEC_NUMERIC_COLUMNS) {
        table.specificType(column, DOUBLE);
      }
      table.boolean("mandatoryRotation").notNullable().defaultTo(false);
      table.text("corrugationScoreLines");
      table.text("printScoreLines");
      table
        .integer("corrugationId")
        .unsigned()
        .references("id")
        .inTable("corrugations")
        .onDelete("RESTRICT");
      table
        .integer("productionRouteId")
        .unsigned()
        .references("id")
        .inTable("production_routes")
        .onDelete("RESTRICT");
      table.specificType("sheetLength", DOUBLE);
      table.specificType("sheetWidth", DOUBLE);
      table.specificType("wastePct", DOUBLE).notNullable().defaultTo(0);
      table.specificType("utilityPct", DOUBLE).notNullable().defaultTo(0);
      table.specificType("discountPct", DOUBLE).notNullable().defaultTo(0);
      table.specificType("surchargePct", DOUBLE).notNullable().defaultTo(0);
      table.date("tariffDate");
      table.timestamp("calculatedAt", { useTz: true });

      table.index(["modelId"]);
      table.index(["corrugationId"]);
      table.index(["productionRouteId"]);
    });
  }

  await knex.raw(
    `ALTER TABLE quotations ALTER COLUMN "productId" DROP NOT NULL`,
  );
  await addCheck(
    knex,
    "quotations",
    "quotations_product_or_description_check",
    `"productId" IS NOT NULL OR btrim(COALESCE("productDescription", '')) <> ''`,
  );
  await addCheck(
    knex,
    "quotations",
    "quotations_sheet_check",
    `("sheetLength" IS NULL OR "sheetLength" > 0) AND ("sheetWidth" IS NULL OR "sheetWidth" > 0)`,
  );
  await addCheck(
    knex,
    "quotations",
    "quotations_costing_pct_check",
    `"wastePct" >= 0 AND "wastePct" < 100 AND "utilityPct" >= 0 AND "discountPct" >= 0 AND "discountPct" <= 100 AND "surchargePct" >= 0`,
  );
}

export async function createQuotationProposalsTable(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable("quotation_proposals"))) {
    await knex.schema.createTable("quotation_proposals", (table) => {
      idColumns(knex, table);
      table
        .integer("quotationId")
        .unsigned()
        .notNullable()
        .references("id")
        .inTable("quotations")
        .onDelete("CASCADE");
      table.integer("position").notNullable();
      table.specificType("quantity", DOUBLE).notNullable();
      table.text("freightType").notNullable();
      table
        .integer("deliveryZoneId")
        .unsigned()
        .references("id")
        .inTable("delivery_zones")
        .onDelete("RESTRICT");
      table.text("truckType");
      table.specificType("truckSharePct", DOUBLE);
      table.specificType("unitCost", DOUBLE).notNullable();
      table.specificType("suggestedPrice", DOUBLE).notNullable();
      table.decimal("typedPrice", 18, 4);
      table.jsonb("costSnapshot").notNullable();
      table.boolean("isSelected").notNullable().defaultTo(false);
      withTimestamps(knex, table);

      table.index(["quotationId"]);
      table.index(["deliveryZoneId"]);
    });
    // Deferrable so a replace-set can permute positions of retained rows in place.
    await knex.raw(
      `ALTER TABLE quotation_proposals
         ADD CONSTRAINT "quotation_proposals_quotationid_position_unique"
           UNIQUE ("quotationId", "position") DEFERRABLE INITIALLY IMMEDIATE,
         ADD CONSTRAINT quotation_proposals_position_check CHECK ("position" BETWEEN 1 AND 4),
         ADD CONSTRAINT quotation_proposals_quantity_check CHECK ("quantity" > 0),
         ADD CONSTRAINT quotation_proposals_freight_type_check
           CHECK ("freightType" IN ('pickup', 'quoted', 'customer')),
         ADD CONSTRAINT quotation_proposals_truck_type_check
           CHECK ("truckType" IS NULL OR "truckType" IN ('own', 'contracted')),
         ADD CONSTRAINT quotation_proposals_truck_share_check
           CHECK ("truckSharePct" IS NULL OR "truckSharePct" >= 0),
         ADD CONSTRAINT quotation_proposals_typed_price_check
           CHECK ("typedPrice" IS NULL OR "typedPrice" >= 0),
         ADD CONSTRAINT quotation_proposals_freight_check
           CHECK ("freightType" <> 'quoted'
             OR ("deliveryZoneId" IS NOT NULL AND "truckType" IS NOT NULL AND "truckSharePct" IS NOT NULL))`,
    );
    await knex.raw(
      `CREATE UNIQUE INDEX "quotation_proposals_one_selected_index"
         ON quotation_proposals ("quotationId") WHERE "isSelected"`,
    );
  }
  await attachAudit(knex, "quotation_proposals", {
    exclude: AUDIT_REDACT.quotation_proposals,
    parent: { parent: "quotations", fk: "quotationId" },
  });
}

export async function createQuotationInksTable(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable("quotation_inks"))) {
    await knex.schema.createTable("quotation_inks", (table) => {
      idColumns(knex, table);
      table
        .integer("quotationId")
        .unsigned()
        .notNullable()
        .references("id")
        .inTable("quotations")
        .onDelete("CASCADE");
      table.integer("position").notNullable();
      table
        .integer("colorId")
        .unsigned()
        .notNullable()
        .references("id")
        .inTable("colors")
        .onDelete("RESTRICT");
      table.specificType("coveragePct", DOUBLE).notNullable().defaultTo(100);
      withTimestamps(knex, table);

      table.index(["quotationId"]);
      table.index(["colorId"]);
      table.unique(["quotationId", "position"]);
    });
    await knex.raw(
      `ALTER TABLE quotation_inks
         ADD CONSTRAINT quotation_inks_coverage_check
           CHECK ("coveragePct" > 0 AND "coveragePct" <= 100)`,
    );
  }
  await attachAudit(knex, "quotation_inks", {
    parent: { parent: "quotations", fk: "quotationId" },
  });
}

const NON_NEGATIVE_VALUES = [
  "minArea1",
  "minArea2",
  "minArea3",
  "price1",
  "price2",
  "price3",
  "setupPrice",
  "coveragePrice",
  "ownTruckPrice",
  "contractedTruckPrice",
]
  .map((column) => `COALESCE("${column}", 0) >= 0`)
  .join(" AND ");

const TIER_RULES = `(("price2" IS NULL) = ("minArea2" IS NULL))
  AND (("price3" IS NULL) = ("minArea3" IS NULL))
  AND ("minArea3" IS NULL OR "minArea2" IS NOT NULL)
  AND ("minArea2" IS NULL OR "minArea1" IS NULL OR "minArea1" <= "minArea2")
  AND ("minArea3" IS NULL OR "minArea3" >= "minArea2")`;

const ALL_VALUE_COLUMNS = [
  "minArea1",
  "minArea2",
  "minArea3",
  "price1",
  "price2",
  "price3",
  "setupPrice",
  "coveragePrice",
  "ownTruckPrice",
  "contractedTruckPrice",
  "commissionPct",
];

/** Columns of `kind` that must be NULL — every value column that is not one of its own. */
function nullOutside(own: string[]): string {
  return ALL_VALUE_COLUMNS.filter((c) => !own.includes(c))
    .map((c) => `"${c}" IS NULL`)
    .join(" AND ");
}

export async function createQuoteTariffsTable(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable("quote_tariffs"))) {
    await knex.schema.createTable("quote_tariffs", (table) => {
      idColumns(knex, table);
      table.text("kind").notNullable();
      table
        .integer("corrugationId")
        .unsigned()
        .references("id")
        .inTable("corrugations")
        .onDelete("RESTRICT");
      table
        .integer("machineId")
        .unsigned()
        .references("id")
        .inTable("machines")
        .onDelete("RESTRICT");
      table
        .integer("colorTypeId")
        .unsigned()
        .references("id")
        .inTable("color_types")
        .onDelete("RESTRICT");
      table
        .integer("deliveryZoneId")
        .unsigned()
        .references("id")
        .inTable("delivery_zones")
        .onDelete("RESTRICT");
      // Core user: no FK, same as quotations.salesUserId.
      table.integer("salesUserId").unsigned();
      table.date("validFrom").notNullable();
      for (const column of [
        "minArea1",
        "minArea2",
        "minArea3",
        "price1",
        "price2",
        "price3",
        "setupPrice",
        "coveragePrice",
        "ownTruckPrice",
        "contractedTruckPrice",
        "commissionPct",
      ]) {
        table.specificType(column, DOUBLE);
      }
      table.text("createdByUser");
      withTimestamps(knex, table);

      table.index(["corrugationId"]);
      table.index(["machineId"]);
      table.index(["colorTypeId"]);
      table.index(["deliveryZoneId"]);
    });
    await knex.raw(
      `ALTER TABLE quote_tariffs
         ADD CONSTRAINT quote_tariffs_kind_check
           CHECK ("kind" IN ('board', 'machine', 'ink', 'zone', 'commission')),
         ADD CONSTRAINT quote_tariffs_subject_check
           CHECK (num_nonnulls("corrugationId", "machineId", "colorTypeId", "deliveryZoneId", "salesUserId") = 1
             AND CASE "kind"
               WHEN 'board' THEN "corrugationId" IS NOT NULL
               WHEN 'machine' THEN "machineId" IS NOT NULL
               WHEN 'ink' THEN "colorTypeId" IS NOT NULL
               WHEN 'zone' THEN "deliveryZoneId" IS NOT NULL
               ELSE "salesUserId" IS NOT NULL
             END),
         ADD CONSTRAINT quote_tariffs_values_check
           CHECK (${NON_NEGATIVE_VALUES}
             AND (("commissionPct" IS NULL) OR ("commissionPct" >= 0 AND "commissionPct" < 100))
             AND CASE "kind"
               WHEN 'board' THEN "minArea1" IS NOT NULL AND "price1" IS NOT NULL AND ${TIER_RULES}
                 AND ${nullOutside(["minArea1", "minArea2", "minArea3", "price1", "price2", "price3"])}
               WHEN 'machine' THEN "setupPrice" IS NOT NULL AND "price1" IS NOT NULL AND "minArea1" IS NULL AND ${TIER_RULES}
                 AND ${nullOutside(["minArea2", "minArea3", "price1", "price2", "price3", "setupPrice"])}
               WHEN 'ink' THEN "coveragePrice" IS NOT NULL AND ${nullOutside(["coveragePrice"])}
               WHEN 'zone' THEN "ownTruckPrice" IS NOT NULL AND "contractedTruckPrice" IS NOT NULL
                 AND ${nullOutside(["ownTruckPrice", "contractedTruckPrice"])}
               ELSE "commissionPct" IS NOT NULL AND ${nullOutside(["commissionPct"])}
             END)`,
    );
    await knex.raw(
      `CREATE UNIQUE INDEX "quote_tariffs_version_index"
         ON quote_tariffs ("companyId", "kind",
           COALESCE("corrugationId", "machineId", "colorTypeId", "deliveryZoneId", "salesUserId"),
           "validFrom" DESC)`,
    );
  }
  await attachAudit(knex, "quote_tariffs");
}

export async function up(knex: Knex): Promise<void> {
  await addRouteStageBocas(knex);
  await extendQuotationsTable(knex);
  await createQuotationProposalsTable(knex);
  await createQuotationInksTable(knex);
  await createQuoteTariffsTable(knex);
}

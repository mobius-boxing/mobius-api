import type { Knex } from "knex";

/**
 * usage-telemetry (model.md §Table). Expand-only and tenant-only (no core
 * mirror, C-5 precedent): one row per form session or page visit, with no
 * value a user typed. Every step guards on existence, so a second run is a
 * no-op.
 */
export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable("usage_sessions"))) {
    await knex.raw(`
      CREATE TABLE usage_sessions (
        id bigserial PRIMARY KEY,
        uuid uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
        "companyId" integer NOT NULL,
        "userId" integer NULL,
        "actorRole" text NULL,
        kind text NOT NULL CHECK (kind IN ('form', 'page')),
        "formKey" text NOT NULL CHECK (char_length("formKey") <= 200),
        "startedAt" timestamptz NOT NULL,
        "endedAt" timestamptz NOT NULL,
        "activeMs" integer NOT NULL CHECK ("activeMs" >= 0),
        outcome text NOT NULL CHECK (outcome IN ('submitted', 'cancelled', 'abandoned', 'viewed')),
        "submitAttempts" smallint NOT NULL DEFAULT 0,
        "validationErrors" smallint NOT NULL DEFAULT 0,
        fields jsonb NULL,
        client jsonb NULL,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT usage_sessions_ended_after_started CHECK ("endedAt" >= "startedAt")
      )
    `);
  }
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS usage_sessions_form_started_idx ON usage_sessions ("formKey", "startedAt")`,
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS usage_sessions_started_idx ON usage_sessions ("startedAt")`,
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS usage_sessions_user_started_idx ON usage_sessions ("userId", "startedAt")`,
  );
}

export async function down(): Promise<void> {
  throw new Error("roll-forward only (L-003) — restore from a dump instead");
}

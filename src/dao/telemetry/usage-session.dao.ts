import { db } from "../../database/registry";
import type { UsageSessionInput } from "../../dto/input/telemetry";

export interface IUsageSessionRow {
  id: number;
  uuid: string;
  companyId: number;
  userId: number | null;
  actorRole: string | null;
  kind: "form" | "page";
  formKey: string;
  startedAt: Date;
  endedAt: Date;
  activeMs: number;
  outcome: "submitted" | "cancelled" | "abandoned" | "viewed";
  submitAttempts: number;
  validationErrors: number;
  fields: unknown;
  client: unknown;
  createdAt: Date;
}

export interface IUsageFormStats {
  formKey: string;
  sessions: number;
  submitted: number;
  cancelled: number;
  abandoned: number;
  users: number;
  medianActiveMs: number;
  totalActiveHours: number;
}

export interface IUsageSlowField {
  formKey: string;
  k: string;
  totalFocusMs: number;
  medianFocusMs: number;
  edits: number;
}

export interface IUsagePageStats {
  formKey: string;
  visits: number;
  users: number;
  medianActiveMs: number;
  totalActiveHours: number;
}

const INSERT_CHUNK = 50;

export class UsageSessionDAO {
  async insertMany(
    sessions: readonly UsageSessionInput[],
    owner: { companyId: number; userId: number | null; actorRole: string },
  ): Promise<number> {
    let inserted = 0;
    for (let i = 0; i < sessions.length; i += INSERT_CHUNK) {
      const rows = sessions.slice(i, i + INSERT_CHUNK).map((s) => ({
        companyId: owner.companyId,
        userId: owner.userId,
        actorRole: owner.actorRole,
        kind: s.kind,
        formKey: s.formKey,
        startedAt: s.startedAt,
        endedAt: s.endedAt,
        activeMs: s.activeMs,
        outcome: s.outcome,
        submitAttempts: s.submitAttempts,
        validationErrors: s.validationErrors,
        fields: s.fields ? JSON.stringify(s.fields) : null,
        client: s.client ? JSON.stringify(s.client) : null,
      }));
      await db("tenant")("usage_sessions").insert(rows);
      inserted += rows.length;
    }
    return inserted;
  }

  async formStats(
    companyId: number,
    from: Date,
    to: Date,
  ): Promise<IUsageFormStats[]> {
    const { rows } = await db("tenant").raw(
      `SELECT "formKey",
              count(*)::int AS sessions,
              (count(*) FILTER (WHERE outcome = 'submitted'))::int AS submitted,
              (count(*) FILTER (WHERE outcome = 'cancelled'))::int AS cancelled,
              (count(*) FILTER (WHERE outcome = 'abandoned'))::int AS abandoned,
              count(DISTINCT "userId")::int AS users,
              round(percentile_cont(0.5) WITHIN GROUP (ORDER BY "activeMs"))::int AS "medianActiveMs",
              round((sum("activeMs") / 3600000.0)::numeric, 2)::float8 AS "totalActiveHours"
         FROM usage_sessions
        WHERE "companyId" = ? AND kind = 'form' AND "startedAt" >= ? AND "startedAt" < ?
        GROUP BY "formKey"
        ORDER BY sum("activeMs") DESC, "formKey"`,
      [companyId, from, to],
    );
    return rows;
  }

  async fieldStats(
    companyId: number,
    from: Date,
    to: Date,
  ): Promise<IUsageSlowField[]> {
    const { rows } = await db("tenant").raw(
      `SELECT s."formKey",
              f->>'k' AS k,
              sum((f->>'focusMs')::bigint)::float8 AS "totalFocusMs",
              round(percentile_cont(0.5) WITHIN GROUP (ORDER BY (f->>'focusMs')::bigint))::float8 AS "medianFocusMs",
              sum((f->>'edits')::bigint)::float8 AS edits
         FROM usage_sessions s, jsonb_array_elements(s.fields) AS f
        WHERE s."companyId" = ? AND s.kind = 'form' AND s.fields IS NOT NULL
          AND s."startedAt" >= ? AND s."startedAt" < ?
        GROUP BY s."formKey", f->>'k'`,
      [companyId, from, to],
    );
    return rows;
  }

  async pageStats(
    companyId: number,
    from: Date,
    to: Date,
  ): Promise<IUsagePageStats[]> {
    const { rows } = await db("tenant").raw(
      `SELECT "formKey",
              count(*)::int AS visits,
              count(DISTINCT "userId")::int AS users,
              round(percentile_cont(0.5) WITHIN GROUP (ORDER BY "activeMs"))::int AS "medianActiveMs",
              round((sum("activeMs") / 3600000.0)::numeric, 2)::float8 AS "totalActiveHours"
         FROM usage_sessions
        WHERE "companyId" = ? AND kind = 'page' AND "startedAt" >= ? AND "startedAt" < ?
        GROUP BY "formKey"
        ORDER BY sum("activeMs") DESC, "formKey"`,
      [companyId, from, to],
    );
    return rows;
  }

  /** UTC days (`YYYY-MM-DD`) that still hold rows older than `before`, oldest first. */
  async daysBefore(
    companyId: number,
    before: Date,
    limit: number,
  ): Promise<string[]> {
    const { rows } = await db("tenant").raw(
      `SELECT DISTINCT to_char("startedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day
         FROM usage_sessions
        WHERE "companyId" = ? AND "startedAt" < ?
        ORDER BY day
        LIMIT ?`,
      [companyId, before, limit],
    );
    return rows.map((r: { day: string }) => r.day);
  }

  async rowsOfDay(companyId: number, day: string): Promise<IUsageSessionRow[]> {
    const { rows } = await db("tenant").raw(
      `SELECT * FROM usage_sessions
        WHERE "companyId" = ?
          AND "startedAt" >= (?::date)::timestamp AT TIME ZONE 'UTC'
          AND "startedAt" < ((?::date) + 1)::timestamp AT TIME ZONE 'UTC'
        ORDER BY id`,
      [companyId, day, day],
    );
    return rows;
  }

  async deleteByIds(companyId: number, ids: readonly number[]): Promise<void> {
    const CHUNK = 5000;
    for (let i = 0; i < ids.length; i += CHUNK) {
      await db("tenant")("usage_sessions")
        .where("companyId", companyId)
        .whereIn("id", ids.slice(i, i + CHUNK))
        .del();
    }
  }
}

import { Request } from "express";
import type { Knex } from "knex";
import { db } from "../../database/registry";
import { IDataPaginator } from "../../database/d.types";
import {
  IQuoteTariff,
  IQuoteTariffRow,
  IQuoteTariffWrite,
  QUOTE_TARIFF_KINDS,
  QuoteTariffKind,
  TARIFF_VALUE_KEYS,
} from "../../interfaces/quote-tariff/quote-tariff.interfaces";
import {
  buildCountQuery,
  buildQuery,
  createQueryConfig,
  parseQueryParams,
  type ParsedQuery,
} from "../../utils/queryBuilder";
import { applyCompanyScope } from "../../utils/daoScope";
import {
  assertUuidParam,
  FilterValidationError,
  parseEnumParam,
} from "../../utils/query-params";
import { todayInBuenosAires } from "../../utils/buenosAiresDay";
import { CoreClient } from "../../services/core-client.service";
import { rejectUnknownListParams } from "../quotation/quotation.dao";
import { isoDay } from "../../dto/input/quote-tariff";

const TABLE = "quote_tariffs";

type TableSubject = {
  column: string;
  table: string;
  nameColumn: string;
};

/** Subject column of each kind; `commission` has none here: its subject is a core user. */
export const TARIFF_SUBJECTS: Record<
  Exclude<QuoteTariffKind, "commission">,
  TableSubject
> = {
  board: { column: "corrugationId", table: "corrugations", nameColumn: "code" },
  machine: {
    column: "machineId",
    table: "machines",
    nameColumn: "description",
  },
  ink: { column: "colorTypeId", table: "color_types", nameColumn: "name" },
  zone: {
    column: "deliveryZoneId",
    table: "delivery_zones",
    nameColumn: "code",
  },
};

export const SUBJECT_COLUMN: Record<QuoteTariffKind, string> = {
  board: "corrugationId",
  machine: "machineId",
  ink: "colorTypeId",
  zone: "deliveryZoneId",
  commission: "salesUserId",
};

const LIST_PARAMS = [
  "page",
  "limit",
  "sortBy",
  "sortOrder",
  "search",
  "kind",
  "subjectUuid",
  "effectiveOn",
  "companyId",
] as const;
const SORT_KEYS = ["subjectName", "validFrom"] as const;

export class QuoteTariffDAO {
  static subjectIdOf(row: IQuoteTariffRow): number {
    const id =
      row.corrugationId ??
      row.machineId ??
      row.colorTypeId ??
      row.deliveryZoneId ??
      row.salesUserId;
    return id as number;
  }

  /** The subject's numeric id inside the company, or `null` (a 404 for the caller). */
  async resolveSubjectId(
    kind: QuoteTariffKind,
    uuid: string,
    companyId: number,
  ): Promise<number | null> {
    if (kind === "commission") {
      const userId = await CoreClient.userIdByUuid(uuid);
      const [user] = userId ? await CoreClient.usersByIds([userId]) : [];
      return user && user.companyId === companyId ? user.id : null;
    }
    const row = await db("tenant")(TARIFF_SUBJECTS[kind].table)
      .where({ uuid, companyId })
      .select("id")
      .first();
    return row?.id ?? null;
  }

  async getRowByUuid(
    uuid: string,
    companyId: number,
  ): Promise<IQuoteTariffRow | null> {
    const query = db("tenant")(TABLE).where({ uuid });
    applyCompanyScope(query, TABLE, companyId);
    return (await query.first()) ?? null;
  }

  async getByUuid(
    uuid: string,
    companyId: number,
  ): Promise<IQuoteTariff | null> {
    const row = await this.getRowByUuid(uuid, companyId);
    if (!row) return null;
    const query = this.listQuery(db("tenant"), row.kind, companyId).where(
      `${TABLE}.id`,
      row.id,
    );
    const [mapped] = await this.mapRows(row.kind, [await query.first()]);
    return mapped;
  }

  async versionExists(
    companyId: number,
    kind: QuoteTariffKind,
    subjectId: number,
    validFrom: string,
    exceptId?: number,
  ): Promise<boolean> {
    const query = db("tenant")(TABLE)
      .where({
        companyId,
        kind,
        [SUBJECT_COLUMN[kind]]: subjectId,
        validFrom,
      })
      .select("id");
    if (exceptId !== undefined) query.whereNot("id", exceptId);
    return (await query.first()) !== undefined;
  }

  async create(
    item: Required<
      Pick<
        IQuoteTariffWrite,
        "uuid" | "companyId" | "kind" | "subjectId" | "validFrom" | "values"
      >
    > &
      Pick<IQuoteTariffWrite, "createdByUser">,
  ): Promise<string> {
    const [row] = await db("tenant")(TABLE)
      .insert({
        uuid: item.uuid,
        companyId: item.companyId,
        kind: item.kind,
        [SUBJECT_COLUMN[item.kind]]: item.subjectId,
        validFrom: item.validFrom,
        ...item.values,
        createdByUser: item.createdByUser ?? null,
      })
      .returning("uuid");
    return row.uuid as string;
  }

  async update(
    id: number,
    patch: { validFrom?: string; values?: Record<string, number | null> },
  ): Promise<void> {
    await db("tenant")(TABLE)
      .where({ id })
      .update({
        ...(patch.validFrom !== undefined
          ? { validFrom: patch.validFrom }
          : {}),
        ...(patch.values ?? {}),
        updatedAt: db("tenant").fn.now(),
      });
  }

  async delete(id: number): Promise<boolean> {
    return (await db("tenant")(TABLE).where({ id }).delete()) > 0;
  }

  /** Base select of one kind: the row, its subject (uuid, name) and whether it is the version in force today. */
  private listQuery(
    knex: Knex,
    kind: QuoteTariffKind,
    companyId: number,
  ): Knex.QueryBuilder {
    const subjectColumn = SUBJECT_COLUMN[kind];
    const query = knex(TABLE)
      .select(
        `${TABLE}.*`,
        knex.raw(`${this.inForceSql(subjectColumn, "?")} as "isCurrent"`, [
          todayInBuenosAires(),
        ]),
      )
      .where(`${TABLE}.kind`, kind);
    applyCompanyScope(query, TABLE, companyId);
    if (kind !== "commission") {
      const { table, nameColumn } = TARIFF_SUBJECTS[kind];
      query
        .select(
          knex.raw(`subj.uuid as "subjectUuid"`),
          knex.raw(
            kind === "machine"
              ? `COALESCE(NULLIF(subj.description, ''), subj.code) as "subjectName"`
              : `subj."${nameColumn}" as "subjectName"`,
          ),
        )
        .join(`${table} as subj`, `${TABLE}.${subjectColumn}`, "subj.id");
    }
    return query;
  }

  private inForceSql(subjectColumn: string, dateParam: string): string {
    return `${TABLE}."validFrom" = (
      SELECT max(newer."validFrom") FROM ${TABLE} newer
       WHERE newer."companyId" = ${TABLE}."companyId" AND newer."kind" = ${TABLE}."kind"
         AND newer."${subjectColumn}" = ${TABLE}."${subjectColumn}"
         AND newer."validFrom" <= ${dateParam})`;
  }

  async getAllWithFilters(
    req: Request,
    companyId: number,
  ): Promise<IDataPaginator<IQuoteTariff>> {
    rejectUnknownListParams(req, LIST_PARAMS, SORT_KEYS);
    const parsedQuery: ParsedQuery = parseQueryParams(req);
    delete parsedQuery.filters.companyId;

    const kind = parseEnumParam(
      "kind",
      parsedQuery.filters.kind,
      QUOTE_TARIFF_KINDS,
    );
    if (!kind) throw new FilterValidationError("kind is required");
    delete parsedQuery.filters.kind;
    const subjectUuid = assertUuidParam(
      "subjectUuid",
      parsedQuery.filters.subjectUuid,
    );
    delete parsedQuery.filters.subjectUuid;
    const effectiveOnRaw = parsedQuery.filters.effectiveOn;
    delete parsedQuery.filters.effectiveOn;
    let effectiveOn: string | undefined;
    if (effectiveOnRaw !== undefined && effectiveOnRaw !== "") {
      try {
        effectiveOn = isoDay(effectiveOnRaw, "effectiveOn");
      } catch (e) {
        throw new FilterValidationError((e as Error).message);
      }
    }

    // -1 matches nothing: a subject of another company never turns into an unfiltered 200.
    const subjectId =
      subjectUuid === undefined
        ? undefined
        : ((await this.resolveSubjectId(kind, subjectUuid, companyId)) ?? -1);

    const knex = db("tenant");
    const subjectColumn = SUBJECT_COLUMN[kind];
    const applyExtra = (q: Knex.QueryBuilder): Knex.QueryBuilder => {
      applyCompanyScope(q, TABLE, companyId);
      q.where(`${TABLE}.kind`, kind);
      if (subjectId !== undefined) {
        q.where(`${TABLE}.${subjectColumn}`, subjectId);
      }
      if (effectiveOn !== undefined) {
        q.whereRaw(this.inForceSql(subjectColumn, "?"), [effectiveOn]);
      }
      return q;
    };

    if (kind === "commission") {
      return this.commissionPage(
        parsedQuery,
        applyExtra(this.listQuery(knex, kind, companyId)),
      );
    }

    const { table, nameColumn } = TARIFF_SUBJECTS[kind];
    const sortOrder =
      parsedQuery.sortBy === "subjectName" ? parsedQuery.sortOrder : "asc";
    const config = createQueryConfig(TABLE, {
      sorting: { validFrom: { column: "validFrom" } },
      search: { columns: [`subj.${nameColumn}`], operator: "ILIKE" },
      defaultSort: {
        table: "subj",
        column: nameColumn,
        order: sortOrder,
        natural: true,
        thenBy: [{ column: "validFrom", order: "desc" }],
      },
    });
    const dataQuery = applyExtra(this.listQuery(knex, kind, companyId));
    buildQuery(dataQuery, parsedQuery, config);
    const countQuery = applyExtra(knex(TABLE)).join(
      `${table} as subj`,
      `${TABLE}.${subjectColumn}`,
      "subj.id",
    );
    buildCountQuery(countQuery, parsedQuery, config);

    const [rows, totalResult] = await Promise.all([
      dataQuery,
      countQuery.count("* as count").first(),
    ]);
    const totalCount = parseInt(totalResult?.count as string) || 0;
    return {
      success: true,
      data: await this.mapRows(kind, rows),
      page: parsedQuery.page,
      limit: parsedQuery.limit,
      count: rows.length,
      totalCount,
      totalPages: Math.ceil(totalCount / parsedQuery.limit),
    };
  }

  /** Commission subjects are core users: names are only known after the read, so filter, sort and page in memory (a handful of sellers). */
  private async commissionPage(
    parsedQuery: ParsedQuery,
    query: Knex.QueryBuilder,
  ): Promise<IDataPaginator<IQuoteTariff>> {
    const mapped = await this.mapRows("commission", await query);
    const needle = parsedQuery.search?.trim().toLowerCase();
    const filtered = needle
      ? mapped.filter((t) => t.subject.name.toLowerCase().includes(needle))
      : mapped;
    const dir = parsedQuery.sortOrder === "desc" ? -1 : 1;
    filtered.sort((a, b) => {
      if (parsedQuery.sortBy === "validFrom") {
        return dir * a.validFrom.localeCompare(b.validFrom);
      }
      const byName = a.subject.name.localeCompare(b.subject.name, "es", {
        numeric: true,
      });
      return (
        (parsedQuery.sortBy === "subjectName" ? dir : 1) * byName ||
        b.validFrom.localeCompare(a.validFrom)
      );
    });
    const start = (parsedQuery.page - 1) * parsedQuery.limit;
    const data = filtered.slice(start, start + parsedQuery.limit);
    return {
      success: true,
      data,
      page: parsedQuery.page,
      limit: parsedQuery.limit,
      count: data.length,
      totalCount: filtered.length,
      totalPages: Math.ceil(filtered.length / parsedQuery.limit),
    };
  }

  private async mapRows(
    kind: QuoteTariffKind,
    rows: any[],
  ): Promise<IQuoteTariff[]> {
    const users =
      kind === "commission"
        ? new Map(
            (
              await CoreClient.usersByIds([
                ...new Set<number>(rows.map((r) => r.salesUserId)),
              ])
            ).map((u) => [u.id, u]),
          )
        : null;
    return rows.map((row) => {
      const user = users?.get(row.salesUserId);
      const values: Record<string, number> = {};
      for (const key of TARIFF_VALUE_KEYS[kind]) {
        if (row[key] !== null && row[key] !== undefined) {
          values[key] = Number(row[key]);
        }
      }
      return {
        uuid: row.uuid,
        kind,
        subject: user
          ? {
              uuid: user.uuid,
              name: `${user.firstName} ${user.lastName}`.trim(),
            }
          : { uuid: row.subjectUuid ?? "", name: row.subjectName ?? "" },
        validFrom: row.validFrom,
        values,
        isCurrent: row.isCurrent === true,
        createdByUser: row.createdByUser ?? null,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
    });
  }
}

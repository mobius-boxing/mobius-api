import { Request } from "express";
import { db } from "../../database/registry";
import { IDataPaginator } from "../../database/d.types";
import { toCountOut } from "../../utils/numbers";
import { ProductionOrderStepDAO } from "../production-order-step/production-order-step.dao";
import { IMachineType } from "../../interfaces/machine/machine.interfaces";
import {
  parseQueryParams,
  buildQuery,
  buildCountQuery,
  createQueryConfig,
  type QueryBuilderConfig,
  type ParsedQuery,
  type FilterConfigs,
  type SortConfigs,
} from "../../utils/queryBuilder";
import {
  applyCompanyScope,
  companyFilterScope,
  type CompanyScope,
} from "../../utils/daoScope";

const MACHINE_TYPE_FILTERS: FilterConfigs = {
  uuid: { column: "uuid", operator: "=" },
  name: { column: "name", operator: "ILIKE" },
  corrugated: {
    column: "corrugated",
    operator: "=",
    transform: (v: string) => v === "true",
  },
};

const MACHINE_TYPE_SORTING: SortConfigs = {
  name: { column: "name", natural: true },
  createdAt: { column: "createdAt" },
};

const MACHINE_TYPE_QUERY_CONFIG: QueryBuilderConfig = createQueryConfig(
  "machine_types",
  {
    filters: MACHINE_TYPE_FILTERS,
    sorting: MACHINE_TYPE_SORTING,
    search: { columns: ["name", "attribute"], operator: "ILIKE" },
    defaultSort: { column: "name", order: "asc", natural: true },
  },
);

export class MachineTypeDAO {
  private tableName = "machine_types";
  private queryConfig = MACHINE_TYPE_QUERY_CONFIG;

  async create(item: IMachineType): Promise<IMachineType> {
    const knex = db("tenant");
    const [row] = await knex(this.tableName)
      .insert({
        uuid: item.uuid,
        companyId: item.companyId,
        name: item.name,
        location: item.location ?? null,
        requiresDie: item.requiresDie ?? false,
        requiresPlate: item.requiresPlate ?? false,
        attribute: item.attribute ?? null,
        corrugated: item.corrugated ?? false,
        isSupplier: item.isSupplier ?? false,
        convertsToUnits: item.convertsToUnits ?? false,
        generatesSheets: item.generatesSheets ?? null,
      })
      .returning("*");
    return this.mapToInterface(row);
  }

  async getByUuid(
    uuid: string,
    companyId?: CompanyScope,
  ): Promise<IMachineType | null> {
    const knex = db("tenant");
    const query = knex(this.tableName).where(`${this.tableName}.uuid`, uuid);
    applyCompanyScope(query, this.tableName, companyId);
    const row = await query.select(`${this.tableName}.*`).first();
    return row ? { ...this.mapToInterface(row), id: row.id } : null;
  }

  async getIdByUuid(
    uuid: string,
    companyId?: CompanyScope,
  ): Promise<number | null> {
    const knex = db("tenant");
    const query = knex(this.tableName).where(`${this.tableName}.uuid`, uuid);
    applyCompanyScope(query, this.tableName, companyId);
    const row = await query.select(`${this.tableName}.id`).first();
    return row?.id ?? null;
  }

  async update(
    id: number,
    item: Partial<IMachineType>,
  ): Promise<IMachineType | null> {
    const knex = db("tenant");
    const updateData: any = {};
    for (const key of [
      "name",
      "location",
      "requiresDie",
      "requiresPlate",
      "attribute",
      "corrugated",
      "isSupplier",
      "convertsToUnits",
      "generatesSheets",
    ] as const) {
      if (item[key] !== undefined) updateData[key] = item[key];
    }
    updateData.updatedAt = knex.fn.now();
    // D-20: a flag change re-derives the pending steps in the same commit.
    const row = await knex.transaction(async (trx) => {
      const [updated] = await trx(this.tableName)
        .where("id", id)
        .update(updateData)
        .returning("*");
      if (updated && item.convertsToUnits !== undefined) {
        await new ProductionOrderStepDAO().rederivePendingForMachineTypeTrx(
          trx,
          id,
          updated.convertsToUnits === true,
        );
      }
      return updated;
    });
    return row ? this.mapToInterface(row) : null;
  }

  async countMachinesWithSupplier(id: number): Promise<number> {
    const row = await db("tenant")("machines")
      .where("machineTypeId", id)
      .whereNotNull("supplierId")
      .count("* as count")
      .first();
    return toCountOut(row?.count);
  }

  async delete(id: number): Promise<boolean> {
    const knex = db("tenant");
    const deleted = await knex(this.tableName).where("id", id).delete();
    return deleted > 0;
  }

  async getAllWithFilters(req: Request): Promise<IDataPaginator<IMachineType>> {
    const knex = db("tenant");
    const parsedQuery: ParsedQuery = parseQueryParams(req);

    const companyId = companyFilterScope(req);
    delete parsedQuery.filters.companyId;

    const dataQuery = knex(this.tableName).select(`${this.tableName}.*`);
    applyCompanyScope(dataQuery, this.tableName, companyId);
    buildQuery(dataQuery, parsedQuery, this.queryConfig);

    const countQuery = knex(this.tableName);
    applyCompanyScope(countQuery, this.tableName, companyId);
    buildCountQuery(countQuery, parsedQuery, this.queryConfig);

    const [rows, totalResult] = await Promise.all([
      dataQuery,
      countQuery.count("* as count").first(),
    ]);
    const totalCount = parseInt(totalResult?.count as string) || 0;

    return {
      success: true,
      data: rows.map((row: any) => this.mapToInterface(row)),
      page: parsedQuery.page,
      limit: parsedQuery.limit,
      count: rows.length,
      totalCount,
      totalPages: Math.ceil(totalCount / parsedQuery.limit),
    };
  }

  private mapToInterface(record: any): IMachineType {
    return {
      uuid: record.uuid,
      companyId: record.companyId,
      name: record.name,
      location: record.location,
      requiresDie: record.requiresDie,
      requiresPlate: record.requiresPlate,
      attribute: record.attribute,
      corrugated: record.corrugated,
      isSupplier: record.isSupplier ?? false,
      convertsToUnits: record.convertsToUnits ?? false,
      generatesSheets: record.generatesSheets,
      legacyId: record.legacyId,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }
}

import { Request, Response, NextFunction } from "express";
import { v4 as uuidv4 } from "uuid";
import { QuoteTariffDAO } from "../../dao/quote-tariff/quote-tariff.dao";
import {
  QuoteTariffCreateInputDTO,
  QuoteTariffUpdateInputDTO,
} from "../../dto/input/quote-tariff";
import { QuoteCostingRuleError } from "../../services/quote-costing/quote-costing.errors";
import { todayInBuenosAires } from "../../utils/buenosAiresDay";

/**
 * `/api/quote-tariffs` (motor-cotizacion model.md §Tariffs). Hand-rolled
 * rather than `BaseCrudController`: the rows are versions of a subject chosen
 * by `kind`, with the date rules of I-10. Every lookup is scoped to the
 * caller's `req.companyId` (L-009).
 */
export class QuoteTariffController {
  private dao = new QuoteTariffDAO();

  private companyOf(req: Request, res: Response): number | null {
    if (req.companyId === undefined) {
      res
        .status(400)
        .json({ success: false, message: "A company is required" });
      return null;
    }
    return req.companyId;
  }

  private fail(
    res: Response,
    status: number,
    message: string,
    code?: string,
  ): void {
    res
      .status(status)
      .json({ success: false, message, ...(code ? { code } : {}) });
  }

  /** A rule error is answered with its code; any other DTO throw is a plain 400 through the error middleware. */
  private invalid(
    req: Request,
    res: Response,
    next: NextFunction,
    e: unknown,
  ): void {
    if (e instanceof QuoteCostingRuleError) {
      return this.fail(res, e.status, e.message, e.code);
    }
    req.statusCode = 400;
    next(new Error(e instanceof Error ? e.message : "Invalid request"));
  }

  private assertNotBackdated(validFrom: string): void {
    if (validFrom < todayInBuenosAires()) {
      throw new QuoteCostingRuleError(
        400,
        "TARIFF_BACKDATED",
        "validFrom cannot be in the past",
      );
    }
  }

  private versionExists(): QuoteCostingRuleError {
    return new QuoteCostingRuleError(
      409,
      "TARIFF_VERSION_EXISTS",
      "A version of this tariff already starts on that date",
    );
  }

  public async getAll(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const companyId = this.companyOf(req, res);
      if (companyId === null) return;
      res.status(200).json(await this.dao.getAllWithFilters(req, companyId));
    } catch (err) {
      next(err);
    }
  }

  public async create(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const companyId = this.companyOf(req, res);
      if (companyId === null) return;
      let dto: QuoteTariffCreateInputDTO;
      try {
        dto = new QuoteTariffCreateInputDTO(req.body).build();
        this.assertNotBackdated(dto.validFrom);
      } catch (e) {
        return this.invalid(req, res, next, e);
      }
      const subjectId = await this.dao.resolveSubjectId(
        dto.kind,
        dto.subjectUuid,
        companyId,
      );
      if (subjectId === null) return this.fail(res, 404, "Subject not found");
      if (
        await this.dao.versionExists(
          companyId,
          dto.kind,
          subjectId,
          dto.validFrom,
        )
      ) {
        const conflict = this.versionExists();
        return this.fail(res, conflict.status, conflict.message, conflict.code);
      }
      const uuid = uuidv4();
      await this.dao.create({
        uuid,
        companyId,
        kind: dto.kind,
        subjectId,
        validFrom: dto.validFrom,
        values: dto.values,
        createdByUser: req.user?.email ?? null,
      });
      res
        .status(201)
        .json({
          success: true,
          data: await this.dao.getByUuid(uuid, companyId),
        });
    } catch (err) {
      next(err);
    }
  }

  public async update(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const companyId = this.companyOf(req, res);
      if (companyId === null) return;
      const row = await this.dao.getRowByUuid(req.params.uuid, companyId);
      if (!row) return this.fail(res, 404, "Tariff not found");
      let dto: QuoteTariffUpdateInputDTO;
      let values: Record<string, number | null> | undefined;
      try {
        dto = new QuoteTariffUpdateInputDTO(req.body).build();
        if (dto.validFrom !== undefined && dto.validFrom !== row.validFrom) {
          this.assertNotBackdated(dto.validFrom);
        }
        if (dto.values !== undefined) values = dto.valuesFor(row.kind);
      } catch (e) {
        return this.invalid(req, res, next, e);
      }
      const movesDate =
        dto.validFrom !== undefined && dto.validFrom !== row.validFrom;
      if (movesDate) {
        const subjectId = QuoteTariffDAO.subjectIdOf(row);
        if (
          await this.dao.versionExists(
            companyId,
            row.kind,
            subjectId,
            dto.validFrom!,
            row.id,
          )
        ) {
          const conflict = this.versionExists();
          return this.fail(
            res,
            conflict.status,
            conflict.message,
            conflict.code,
          );
        }
      }
      await this.dao.update(row.id, {
        validFrom: movesDate ? dto.validFrom : undefined,
        values,
      });
      res.status(200).json({
        success: true,
        data: await this.dao.getByUuid(row.uuid, companyId),
      });
    } catch (err) {
      next(err);
    }
  }

  public async delete(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const companyId = this.companyOf(req, res);
      if (companyId === null) return;
      const row = await this.dao.getRowByUuid(req.params.uuid, companyId);
      if (!row) return this.fail(res, 404, "Tariff not found");
      await this.dao.delete(row.id);
      res
        .status(200)
        .json({ success: true, message: "Tariff deleted successfully" });
    } catch (err) {
      next(err);
    }
  }
}

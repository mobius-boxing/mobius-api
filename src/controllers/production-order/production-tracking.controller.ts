import { Request, Response, NextFunction } from "express";
import * as tracking from "../../services/production-tracking.service";
import type { ServiceResult } from "../../services/supplier-purchase-order.service";
import {
  ProductionReportCreateInputDTO,
  StepSkipInputDTO,
} from "../../dto/input/production-order";

/**
 * Route tracking under `/api/production-orders` (terminadora-route-tracking
 * model.md): thin req/res translation of the tracking service; every call is
 * scoped to the caller's `req.companyId` (L-009).
 */
export class ProductionTrackingController {
  private companyOf(req: Request, res: Response): number | null {
    if (req.companyId === undefined) {
      res
        .status(400)
        .json({ success: false, message: "A company is required" });
      return null;
    }
    return req.companyId;
  }

  private send<T>(res: Response, result: ServiceResult<T>, status = 200): void {
    if (!result.ok) {
      res.status(result.status).json({
        success: false,
        message: result.message,
        ...(result.code ? { code: result.code } : {}),
        ...(result.details !== undefined ? { details: result.details } : {}),
      });
      return;
    }
    res.status(status).json({ success: true, data: result.data });
  }

  private invalid(req: Request, next: NextFunction, e: unknown): void {
    req.statusCode = 400;
    next(new Error(e instanceof Error ? e.message : "Invalid request"));
  }

  private username(req: Request): string {
    return req.user?.email ?? "unknown";
  }

  public async getTracking(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const companyId = this.companyOf(req, res);
      if (companyId === null) return;
      const result = await tracking.getTracking(req, companyId);
      if (!result.ok) return this.send(res, result);
      res.status(200).json(result.data);
    } catch (err) {
      next(err);
    }
  }

  public async getSummary(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const companyId = this.companyOf(req, res);
      if (companyId === null) return;
      res.status(200).json({
        success: true,
        data: await tracking.getTrackingSummary(req, companyId),
      });
    } catch (err) {
      next(err);
    }
  }

  public async getSteps(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const companyId = this.companyOf(req, res);
      if (companyId === null) return;
      this.send(res, await tracking.getSteps(companyId, req.params.uuid));
    } catch (err) {
      next(err);
    }
  }

  public async createReport(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const companyId = this.companyOf(req, res);
      if (companyId === null) return;
      let dto: ProductionReportCreateInputDTO;
      try {
        dto = new ProductionReportCreateInputDTO(req.body).build();
      } catch (e) {
        return this.invalid(req, next, e);
      }
      this.send(
        res,
        await tracking.registerReport(
          companyId,
          req.params.uuid,
          req.params.stepUuid,
          this.username(req),
          dto,
        ),
        201,
      );
    } catch (err) {
      next(err);
    }
  }

  public async skipStep(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const companyId = this.companyOf(req, res);
      if (companyId === null) return;
      let dto: StepSkipInputDTO;
      try {
        dto = new StepSkipInputDTO(req.body).build();
      } catch (e) {
        return this.invalid(req, next, e);
      }
      this.send(
        res,
        await tracking.skipStep(
          companyId,
          req.params.uuid,
          req.params.stepUuid,
          this.username(req),
          dto,
        ),
      );
    } catch (err) {
      next(err);
    }
  }

  public async voidReport(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const companyId = this.companyOf(req, res);
      if (companyId === null) return;
      // superAdmin clients send `companyId` on every request (operating as).
      const extra = Object.keys(req.body ?? {}).filter((k) => k !== "companyId");
      if (extra.length > 0) {
        return this.invalid(
          req,
          next,
          new Error(`This endpoint takes no body (got ${extra.join(", ")})`),
        );
      }
      this.send(
        res,
        await tracking.voidReport(
          companyId,
          req.params.uuid,
          req.params.reportUuid,
          this.username(req),
        ),
      );
    } catch (err) {
      next(err);
    }
  }

  public async getLabel(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const companyId = this.companyOf(req, res);
      if (companyId === null) return;
      this.send(res, await tracking.getLabel(companyId, req.params.uuid));
    } catch (err) {
      next(err);
    }
  }
}

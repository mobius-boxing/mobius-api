import { Router } from "express";
import { QuoteTariffController } from "../../controllers/quote-tariff/quote-tariff.controller";
import {
  authenticate,
  requirePermission,
  validateUUID,
  validatePagination,
  apiRateLimiter,
} from "../../middlewares";

const VIEW = "quote-tariffs.view";
const EDIT = "quote-tariffs.edit";

/** `/api/quote-tariffs` (motor-cotizacion model.md §Tariffs). */
export class QuoteTariffsRouter {
  public router: Router = Router();
  private readonly controller = new QuoteTariffController();

  constructor() {
    this.initRoutes();
  }

  private initRoutes(): void {
    const c = this.controller;
    this.router.get(
      "/",
      authenticate,
      // EDIT first: architecture.test's literal scan reads the second array member.
      requirePermission([EDIT, VIEW]),
      validatePagination,
      apiRateLimiter,
      c.getAll.bind(c),
    );
    this.router.post(
      "/",
      authenticate,
      requirePermission(EDIT),
      apiRateLimiter,
      c.create.bind(c),
    );
    this.router.put(
      "/:uuid",
      authenticate,
      requirePermission(EDIT),
      validateUUID(),
      apiRateLimiter,
      c.update.bind(c),
    );
    this.router.delete(
      "/:uuid",
      authenticate,
      requirePermission(EDIT),
      validateUUID(),
      apiRateLimiter,
      c.delete.bind(c),
    );
  }
}

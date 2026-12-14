import { Router } from "express";
import { TelemetryController } from "../../controllers/telemetry/telemetry.controller";
import {
  authenticate,
  requireSuperAdmin,
  apiRateLimiter,
} from "../../middlewares";
import { telemetryRateLimiter } from "../../middlewares/rate-limit.middleware";

/**
 * /api/telemetry — usage metrics (auto-mounted by IndexRouter). Ingest is open
 * to every authenticated role: the body never names a company or a user, both
 * come from the request context. The report is superAdmin-only and reads the
 * company the superAdmin selected with ?companyId.
 */
export class TelemetryRouter {
  public router: Router = Router();
  private readonly controller = new TelemetryController();

  constructor() {
    this.initRoutes();
  }

  private initRoutes(): void {
    this.router.post(
      "/sessions",
      authenticate,
      telemetryRateLimiter,
      this.controller.ingest.bind(this.controller),
    );
    this.router.get(
      "/report",
      authenticate,
      requireSuperAdmin(),
      apiRateLimiter,
      this.controller.report.bind(this.controller),
    );
  }
}

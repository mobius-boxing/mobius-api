import { Request, Response, NextFunction } from "express";
import { UsageSessionDAO } from "../../dao/telemetry/usage-session.dao";
import {
  UsageReportQueryDTO,
  UsageSessionBatchInputDTO,
} from "../../dto/input/telemetry";
import { CoreClient } from "../../services/core-client.service";

const SLOW_FIELDS_PER_FORM = 5;

export class TelemetryController {
  private readonly dao = new UsageSessionDAO();

  async ingest(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      if (process.env.USAGE_TELEMETRY === "off") {
        res.status(202).json({ success: true, data: { accepted: 0 } });
        return;
      }
      const sessions = new UsageSessionBatchInputDTO(req.body).build();
      const user = req.user!;
      const accepted = await this.dao.insertMany(sessions, {
        companyId: req.companyId!,
        userId: await CoreClient.userIdByUuid(user.userId),
        actorRole: user.role,
      });
      res.status(202).json({ success: true, data: { accepted } });
    } catch (err) {
      next(err);
    }
  }

  async report(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const { from, to } = new UsageReportQueryDTO(req.query).build();
      const companyId = req.companyId!;
      const [forms, fields, pages] = await Promise.all([
        this.dao.formStats(companyId, from, to),
        this.dao.fieldStats(companyId, from, to),
        this.dao.pageStats(companyId, from, to),
      ]);
      res.status(200).json({
        success: true,
        data: {
          from: from.toISOString(),
          to: to.toISOString(),
          forms: forms.map((form) => ({
            ...form,
            slowFields: fields
              .filter((f) => f.formKey === form.formKey)
              .sort((a, b) => b.totalFocusMs - a.totalFocusMs)
              .slice(0, SLOW_FIELDS_PER_FORM)
              .map(({ k, totalFocusMs, medianFocusMs, edits }) => ({
                k,
                totalFocusMs,
                medianFocusMs,
                edits,
              })),
          })),
          pages,
        },
      });
    } catch (err) {
      next(err);
    }
  }
}

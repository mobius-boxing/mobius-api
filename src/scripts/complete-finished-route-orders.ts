/**
 * `npm run tracking:complete-finished [-- --company <id>]` (route tracking A1-3).
 *
 * Completes every non-voided production order whose route has steps and none
 * pending but whose `completedAt` is still empty, through the same lifecycle
 * path as route end (sales-order lock + automatic fulfilment). Idempotent: a
 * second run finds nothing. Run once per environment after the deploy.
 */
import dotenv from "dotenv";
import { withAuditContext } from "../database/audit-context";
import { forEachTrackingTenant } from "../dao/production-order-step/tracking-fleet";
import {
  completeFinishedRoute,
  finishedRouteOrderIds,
} from "../services/production-tracking.service";

const USERNAME = "tracking:complete-finished";

function parseCompany(argv: string[]): number[] | null {
  const i = argv.indexOf("--company");
  if (i < 0) return null;
  const id = Number(argv[i + 1]);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error("--company needs a numeric company id");
  }
  return [id];
}

export async function run(argv: string[]): Promise<number> {
  const only = parseCompany(argv);
  let completed = 0;
  const { failed } = await forEachTrackingTenant(only, async (companyId) => {
    const ids = await finishedRouteOrderIds(companyId);
    let done = 0;
    for (const id of ids) {
      const ok = await withAuditContext(
        { source: "script", username: USERNAME, companyId },
        () => completeFinishedRoute(id, USERNAME),
      );
      if (ok) done++;
    }
    completed += done;
    if (ids.length > 0) {
      console.log(
        `company ${companyId}: ${done} of ${ids.length} order(s) completed`,
      );
    }
  });
  console.log(
    `tracking:complete-finished: ${completed} order(s) completed${failed.length ? `; failed tenants: ${failed.join(", ")}` : ""}`,
  );
  return failed.length ? 1 : 0;
}

if (require.main === module) {
  dotenv.config();
  run(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}

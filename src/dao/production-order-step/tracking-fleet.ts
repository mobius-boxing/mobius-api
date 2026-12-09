import { connectAll, disconnectAll, withTenant } from "../../database/registry";
import { CoreClient } from "../../services/core-client.service";

/**
 * Runs `fn` once per tenant of this process's product, each inside its own
 * `withTenant` scope, and owns the connection lifecycle. It lives beside the
 * step DAO because the architecture check keeps the registry out of scripts
 * and services (route tracking A1-3 script).
 */
export async function forEachTrackingTenant(
  only: number[] | null,
  fn: (companyId: number) => Promise<void>,
): Promise<{ failed: number[] }> {
  const failed: number[] = [];
  await connectAll();
  try {
    const active = await CoreClient.activeCompanyIds();
    const companyIds = only
      ? active.filter((id) => only.includes(id))
      : [...active];
    for (const companyId of companyIds) {
      try {
        await withTenant(companyId, () => fn(companyId));
      } catch (err) {
        failed.push(companyId);
        console.error(
          `[tracking] tenant ${companyId} failed:`,
          err instanceof Error ? err.message : err,
        );
      }
    }
  } finally {
    await disconnectAll();
  }
  return { failed };
}

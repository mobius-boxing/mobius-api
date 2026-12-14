import { gunzipSync, gzipSync } from "zlib";
import {
  IUsageSessionRow,
  UsageSessionDAO,
} from "../dao/telemetry/usage-session.dao";
import { withTenant } from "../database/registry";
import { CoreClient } from "./core-client.service";
import { FileStorageService } from "./file-storage.service";

const DAY_MS = 24 * 60 * 60 * 1000;
const DAYS_PER_COMPANY_PER_TICK = 7;

const retentionDays = (): number => {
  const parsed = parseInt(process.env.USAGE_ARCHIVE_DAYS ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 60;
};

/** Only whole UTC days older than the retention: a day is exported once, complete. */
export const archiveCutoff = (now: Date, days: number): Date => {
  const threshold = now.getTime() - days * DAY_MS;
  return new Date(Math.floor(threshold / DAY_MS) * DAY_MS);
};

const archiveKey = (companyId: number, day: string): string =>
  `usage-archive/company-${companyId}/${day}.ndjson.gz`;

const parseLines = (gz: Buffer): IUsageSessionRow[] =>
  gunzipSync(gz)
    .toString("utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as IUsageSessionRow);

export class UsageArchiveService {
  private readonly dao = new UsageSessionDAO();
  private readonly storage = new FileStorageService();

  /** Archives every active company of this API's product; one company failing never stops the rest. */
  async run(now: Date = new Date()): Promise<{ days: number; rows: number }> {
    const total = { days: 0, rows: 0 };
    const before = archiveCutoff(now, retentionDays());
    for (const companyId of await CoreClient.activeCompanyIds()) {
      try {
        const outcome = await withTenant(companyId, () =>
          this.archiveCompany(companyId, before),
        );
        total.days += outcome.days;
        total.rows += outcome.rows;
      } catch (err) {
        console.error(
          `[usage-archive] tenant ${companyId} failed:`,
          err instanceof Error ? err.message : err,
        );
      }
    }
    return total;
  }

  private async archiveCompany(
    companyId: number,
    before: Date,
  ): Promise<{ days: number; rows: number }> {
    const outcome = { days: 0, rows: 0 };
    const days = await this.dao.daysBefore(
      companyId,
      before,
      DAYS_PER_COMPANY_PER_TICK,
    );
    for (const day of days) {
      const rows = await this.dao.rowsOfDay(companyId, day);
      if (rows.length === 0) continue;
      const key = archiveKey(companyId, day);
      // A late batch can land rows on a day already exported; merge by uuid so
      // the put never replaces an earlier export with a smaller one.
      const previous = (await this.storage.objectExists(key))
        ? parseLines(await this.storage.getObjectBuffer(key))
        : [];
      const seen = new Set(rows.map((r) => r.uuid));
      const merged = [...previous.filter((r) => !seen.has(r.uuid)), ...rows];
      const body = merged.map((r) => JSON.stringify(r)).join("\n") + "\n";
      await this.storage.putObject(
        key,
        gzipSync(Buffer.from(body, "utf8")),
        "application/gzip",
      );
      await this.dao.deleteByIds(
        companyId,
        rows.map((r) => r.id),
      );
      outcome.days += 1;
      outcome.rows += rows.length;
    }
    return outcome;
  }
}

let timer: NodeJS.Timeout | null = null;
let running = false;

export function startUsageArchiveScheduler(): void {
  const service = new UsageArchiveService();
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const outcome = await service.run();
      if (outcome.rows > 0) {
        console.info(
          `[usage-archive] archived ${outcome.rows} rows over ${outcome.days} company-days`,
        );
      }
    } catch (err) {
      console.error(
        "[usage-archive] run failed:",
        err instanceof Error ? err.message : err,
      );
    } finally {
      running = false;
    }
  };

  setTimeout(() => void tick(), 5 * 60_000).unref();
  timer = setInterval(() => void tick(), 60 * 60 * 1000);
  timer.unref();
}

export function stopUsageArchiveScheduler(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

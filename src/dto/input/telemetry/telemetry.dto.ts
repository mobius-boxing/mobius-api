import { z } from "zod";
import { ValidationError } from "../shared/ValidationError";

export const TELEMETRY_MAX_SESSIONS = 50;
export const TELEMETRY_MAX_FIELDS = 200;

const fieldSchema = z.object({
  k: z.string().min(1).max(120),
  focusMs: z.number().int().min(0),
  edits: z.number().int().min(0),
  refocus: z.number().int().min(0),
});

const clientSchema = z.object({
  product: z.enum(["full", "lite"]),
  app: z.string().max(40),
  vw: z.number().int().min(0),
});

const sessionSchema = z
  .object({
    kind: z.enum(["form", "page"]),
    formKey: z.string().min(1).max(200),
    startedAt: z.iso.datetime({ offset: true }),
    endedAt: z.iso.datetime({ offset: true }),
    activeMs: z.number().int().min(0).max(2_147_483_647),
    outcome: z.enum(["submitted", "cancelled", "abandoned", "viewed"]),
    submitAttempts: z.number().int().min(0).max(32_767).default(0),
    validationErrors: z.number().int().min(0).max(32_767).default(0),
    fields: z.array(fieldSchema).max(TELEMETRY_MAX_FIELDS).nullable().optional(),
    client: clientSchema.nullable().optional(),
  })
  .refine((s) => Date.parse(s.endedAt) >= Date.parse(s.startedAt), {
    path: ["endedAt"],
    message: "endedAt must not precede startedAt",
  })
  .refine((s) => (s.kind === "page") === (s.outcome === "viewed"), {
    path: ["outcome"],
    message: "outcome 'viewed' is for pages only, and pages are always 'viewed'",
  })
  .refine((s) => s.kind === "form" || !s.fields, {
    path: ["fields"],
    message: "pages carry no fields",
  });

const batchSchema = z.object({
  sessions: z.array(sessionSchema).min(1).max(TELEMETRY_MAX_SESSIONS),
});

export type UsageSessionInput = z.infer<typeof sessionSchema>;

const toValidationError = (error: z.ZodError): ValidationError =>
  new ValidationError(
    error.issues.map((issue) => ({
      field: issue.path.join(".") || "body",
      message: issue.message,
    })),
  );

export class UsageSessionBatchInputDTO {
  constructor(private readonly body: unknown) {}

  build(): UsageSessionInput[] {
    const parsed = batchSchema.safeParse(this.body);
    if (!parsed.success) throw toValidationError(parsed.error);
    return parsed.data.sessions;
  }
}

export interface UsageReportWindow {
  from: Date;
  to: Date;
}

const DEFAULT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

const querySchema = z.object({
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
});

export class UsageReportQueryDTO {
  constructor(private readonly query: Record<string, unknown>) {}

  build(now: Date = new Date()): UsageReportWindow {
    const parsed = querySchema.safeParse({
      from: this.query.from,
      to: this.query.to,
    });
    if (!parsed.success) throw toValidationError(parsed.error);
    const to = parsed.data.to ? new Date(parsed.data.to) : now;
    const from = parsed.data.from
      ? new Date(parsed.data.from)
      : new Date(to.getTime() - DEFAULT_WINDOW_MS);
    if (from.getTime() >= to.getTime()) {
      throw new ValidationError([
        { field: "from", message: "from must precede to" },
      ]);
    }
    return { from, to };
  }
}

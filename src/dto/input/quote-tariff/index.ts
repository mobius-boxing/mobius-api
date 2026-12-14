/**
 * Quote tariff DTOs (motor-cotizacion model.md §Tariffs). Like the other
 * hand-validated DTOs they THROW from `build()`; unknown keys are rejected,
 * never dropped (L-007).
 */
import {
  QUOTE_TARIFF_KINDS,
  QuoteTariffKind,
  TARIFF_OPTIONAL_KEYS,
  TARIFF_VALUE_KEYS,
} from "../../../interfaces/quote-tariff/quote-tariff.interfaces";
import { QuoteCostingRuleError } from "../../../services/quote-costing/quote-costing.errors";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const invalidValues = (message: string): QuoteCostingRuleError =>
  new QuoteCostingRuleError(400, "TARIFF_VALUES_INVALID", message);

export function isoDay(value: unknown, name: string): string {
  if (typeof value !== "string" || !DATE_PATTERN.test(value)) {
    throw new Error(`${name} must be a date (YYYY-MM-DD)`);
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== value
  ) {
    throw new Error(`${name} must be a real calendar date`);
  }
  return value;
}

function parseValues(
  kind: QuoteTariffKind,
  raw: unknown,
): Record<string, number | null> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw invalidValues("values must be an object");
  }
  const body = raw as Record<string, unknown>;
  const allowed = TARIFF_VALUE_KEYS[kind];
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      throw invalidValues(`values.${key} does not belong to a ${kind} tariff`);
    }
  }
  const values: Record<string, number | null> = {};
  for (const key of allowed) {
    const value = body[key];
    if (value === undefined || value === null) {
      if (!TARIFF_OPTIONAL_KEYS.has(key)) {
        throw invalidValues(`values.${key} is required`);
      }
      values[key] = null;
      continue;
    }
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw invalidValues(`values.${key} must be a number of zero or more`);
    }
    values[key] = value;
  }
  if (kind === "commission" && (values.commissionPct as number) >= 100) {
    throw invalidValues("values.commissionPct must be below 100");
  }
  if (kind === "board" || kind === "machine") validateTiers(kind, values);
  return values;
}

function validateTiers(
  kind: QuoteTariffKind,
  values: Record<string, number | null>,
): void {
  const { minArea1, minArea2, minArea3, price2, price3 } = values;
  if ((price2 === null) !== (minArea2 === null)) {
    throw invalidValues("price2 and minArea2 must be given together");
  }
  if ((price3 === null) !== (minArea3 === null)) {
    throw invalidValues("price3 and minArea3 must be given together");
  }
  if (minArea3 !== null && minArea2 === null) {
    throw invalidValues("minArea3 needs minArea2");
  }
  const ascending = [kind === "board" ? minArea1 : null, minArea2, minArea3]
    .filter((v): v is number => v !== null && v !== undefined)
    .every((v, i, all) => i === 0 || v >= all[i - 1]);
  if (!ascending) throw invalidValues("minArea thresholds must be ascending");
}

export class QuoteTariffCreateInputDTO {
  kind!: QuoteTariffKind;
  subjectUuid!: string;
  validFrom!: string;
  values!: Record<string, number | null>;

  constructor(private readonly data: unknown) {}

  public build(): this {
    const body = (
      this.data && typeof this.data === "object" ? this.data : {}
    ) as Record<string, unknown>;
    for (const key of Object.keys(body)) {
      if (!["kind", "subjectUuid", "validFrom", "values"].includes(key)) {
        throw new Error(`${key} is not accepted`);
      }
    }
    if (!(QUOTE_TARIFF_KINDS as readonly unknown[]).includes(body.kind)) {
      throw new Error(`kind must be one of ${QUOTE_TARIFF_KINDS.join(", ")}`);
    }
    this.kind = body.kind as QuoteTariffKind;
    if (
      typeof body.subjectUuid !== "string" ||
      !UUID_PATTERN.test(body.subjectUuid.trim())
    ) {
      throw new Error("subjectUuid must be a uuid");
    }
    this.subjectUuid = body.subjectUuid.trim();
    this.validFrom = isoDay(body.validFrom, "validFrom");
    this.values = parseValues(this.kind, body.values);
    return this;
  }
}

/** `kind` and subject are fixed once created; the values are validated against the stored kind by the controller. */
export class QuoteTariffUpdateInputDTO {
  validFrom?: string;
  values?: unknown;

  constructor(private readonly data: unknown) {}

  public build(): this {
    const body = (
      this.data && typeof this.data === "object" ? this.data : {}
    ) as Record<string, unknown>;
    for (const key of Object.keys(body)) {
      if (!["validFrom", "values"].includes(key)) {
        throw new Error(`${key} cannot be changed`);
      }
    }
    if (body.validFrom !== undefined) {
      this.validFrom = isoDay(body.validFrom, "validFrom");
    }
    if (body.values !== undefined) this.values = body.values;
    if (this.validFrom === undefined && this.values === undefined) {
      throw new Error("No updatable field was sent");
    }
    return this;
  }

  public valuesFor(kind: QuoteTariffKind): Record<string, number | null> {
    return parseValues(kind, this.values);
  }
}

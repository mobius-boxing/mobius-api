/** A rule violation with the machine-readable `code` the contract names; controllers answer it as `{ success: false, message, code }`. */
export class QuoteCostingRuleError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "QuoteCostingRuleError";
    Object.setPrototypeOf(this, QuoteCostingRuleError.prototype);
  }
}

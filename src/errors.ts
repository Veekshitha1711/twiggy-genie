/** Domain error with a stable machine-readable code. REST maps it to HTTP; MCP to isError results. */
export class AppError extends Error {
  constructor(
    public code:
      | "UNAUTHORIZED" | "FORBIDDEN" | "NOT_FOUND" | "VALIDATION" | "CONFLICT"
      | "RESTAURANT_CLOSED" | "UNSAFE_DISH" | "CART_EMPTY" | "CART_OTHER_RESTAURANT"
      | "CONFIRMATION_REQUIRED" | "CONFIRMATION_INVALID" | "CONFIRMATION_EXPIRED" | "CONFIRMATION_USED"
      | "CART_CHANGED" | "HIGH_VALUE_RECONFIRM" | "NOT_CANCELLABLE" | "RATE_LIMITED",
    message: string,
    public details?: Record<string, unknown>,
  ) {
    super(message);
  }

  get httpStatus(): number {
    switch (this.code) {
      case "UNAUTHORIZED": return 401;
      case "FORBIDDEN": return 403;
      case "NOT_FOUND": return 404;
      case "RATE_LIMITED": return 429;
      case "VALIDATION": return 400;
      default: return 409;
    }
  }
}

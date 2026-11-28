import { type ApiErrorDetail, type ErrorCode, httpStatusForErrorCode } from "@fuse/shared";

/**
 * The only error type that services throw intentionally. Its `message` is safe to return to
 * clients; anything that is not an AppError is reported as INTERNAL_ERROR without details.
 */
export class AppError extends Error {
  public readonly code: ErrorCode;
  public readonly statusCode: number;
  public readonly details: ApiErrorDetail[] | undefined;

  public constructor(code: ErrorCode, message: string, details?: ApiErrorDetail[]) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.statusCode = httpStatusForErrorCode(code);
    this.details = details;
  }
}

export const notFound = (resource: string): AppError => new AppError("NOT_FOUND", `${resource} not found`);

export const forbidden = (message = "You do not have permission to perform this action"): AppError =>
  new AppError("FORBIDDEN", message);

/** PostgreSQL error introspection (postgres-js surfaces SQLSTATE in `code`). */
export interface PgErrorLike {
  code: string;
  constraint_name?: string;
}

export function isPgError(error: unknown): error is PgErrorLike {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  const { code } = error;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code);
}

export const PG_UNIQUE_VIOLATION = "23505";
export const PG_FOREIGN_KEY_VIOLATION = "23503";
export const PG_CHECK_VIOLATION = "23514";

export function pgConstraint(error: unknown): string | undefined {
  // drizzle wraps driver errors; the original is on `cause`.
  const candidate = isPgError(error) ? error : (error as { cause?: unknown } | null)?.cause;
  if (isPgError(candidate)) {
    return candidate.constraint_name;
  }
  return undefined;
}

export function pgCode(error: unknown): string | undefined {
  if (isPgError(error)) {
    return error.code;
  }
  const cause = (error as { cause?: unknown } | null)?.cause;
  return isPgError(cause) ? cause.code : undefined;
}

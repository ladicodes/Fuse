import type { ErrorCode } from "./errors.js";

/**
 * Every successful JSON response is `{ data: T }`, optionally with `meta` for collections.
 * Every error response is `{ error: ApiErrorBody }`.
 * See docs/API_CONTRACT.md §2.
 */
export interface ApiSuccess<T> {
  data: T;
}

export interface PageMeta {
  /** Opaque cursor for the next page, or null when there are no more results. */
  nextCursor: string | null;
  limit: number;
}

export interface ApiPage<T> {
  data: T[];
  meta: PageMeta;
}

export interface ApiErrorDetail {
  /** JSON path of the offending field, e.g. "body.name". */
  path: string;
  message: string;
}

export interface ApiErrorBody {
  code: ErrorCode;
  message: string;
  requestId: string;
  details?: ApiErrorDetail[];
}

export interface ApiError {
  error: ApiErrorBody;
}

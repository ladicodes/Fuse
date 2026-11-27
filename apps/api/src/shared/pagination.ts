import { z } from "zod";
import { AppError } from "./errors.js";

/**
 * Keyset pagination over (created_at DESC, id DESC). Cursors are opaque base64url JSON and
 * carry no authorization meaning: every page query re-applies the caller's access filters.
 */
export interface Cursor {
  createdAt: Date;
  id: string;
}

const cursorPayload = z.object({ t: z.iso.datetime(), id: z.uuid() });

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify({ t: cursor.createdAt.toISOString(), id: cursor.id }), "utf8").toString("base64url");
}

export function decodeCursor(value: string): Cursor {
  try {
    const parsed = cursorPayload.parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
    return { createdAt: new Date(parsed.t), id: parsed.id };
  } catch {
    throw new AppError("VALIDATION_ERROR", "Invalid pagination cursor", [
      { path: "querystring.cursor", message: "Cursor is malformed" },
    ]);
  }
}

export const paginationQuery = {
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().min(1).max(512).optional(),
};

/** Given `limit + 1` rows ordered by (timestamp DESC, id DESC), returns the page and next cursor. */
export function paginate<T>(
  rows: T[],
  limit: number,
  toCursor: (row: T) => Cursor,
): { items: T[]; nextCursor: string | null } {
  if (rows.length <= limit) {
    return { items: rows, nextCursor: null };
  }
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return { items, nextCursor: last === undefined ? null : encodeCursor(toCursor(last)) };
}

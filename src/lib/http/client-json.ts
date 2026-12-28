/**
 * Pure browser-safe JSON response helpers shared across client components.
 * Zero Node.js / server imports.
 */

export interface ClientJsonResponse<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  ok: boolean;
  status: number;
  data: T;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Parses a Fetch `Response` body strictly as a plain JSON object.
 * - Returns `ok: true` ONLY when `res.ok`, JSON parses cleanly to a plain object
 *   (not null, array, or primitive), and `obj.success === true`.
 * - Preserves `status` (e.g. HTTP 409 conflict) and parsed `data` object (or `{}` on malformed/non-object JSON).
 */
export async function readClientJson<
  T extends Record<string, unknown> = Record<string, unknown>,
>(res: Response): Promise<ClientJsonResponse<T>> {
  let raw: unknown = null;
  let validJson = true;
  try {
    raw = await res.json();
  } catch {
    validJson = false;
  }
  const obj = isPlainObject(raw) ? raw : {};
  if (!isPlainObject(raw)) validJson = false;
  return {
    ok: res.ok && validJson && obj.success === true,
    status: res.status,
    data: obj as T,
  };
}

import { badRequest } from "../http/errors.ts"

const MAX_CURSOR_LENGTH = 4096
const BASE64URL = /^[A-Za-z0-9_-]+$/
const PG_TIMESTAMP_TEXT =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-](\d{2})(?::?(\d{2}))?(?::?(\d{2}))?)$/

/** Decode an opaque cursor into a non-array JSON object, or answer 400. */
export function decodeCursorRecord(cursor: string): Record<string, unknown> {
  if (
    typeof cursor !== "string" ||
    cursor.length === 0 ||
    cursor.length > MAX_CURSOR_LENGTH ||
    !BASE64URL.test(cursor)
  ) {
    throw badRequest("invalid cursor")
  }
  let parsed: unknown
  try {
    const bytes = Buffer.from(cursor, "base64url")
    if (bytes.length === 0 || bytes.toString("base64url") !== cursor) throw new Error("not canonical base64url")
    parsed = JSON.parse(bytes.toString("utf8"))
  } catch {
    throw badRequest("invalid cursor")
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || containsNull(parsed)) {
    throw badRequest("invalid cursor")
  }
  return parsed as Record<string, unknown>
}

/**
 * PostgreSQL's exact `timestamptz::text` precision (microseconds), validated
 * before casting back. Rejects impossible dates, times, offsets and null bytes.
 */
export function isTimestampText(value: unknown): value is string {
  if (typeof value !== "string" || value.includes("\0")) return false
  const match = PG_TIMESTAMP_TEXT.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  const offsetHour = match[9] === undefined ? 0 : Number(match[9])
  const offsetMinute = match[10] === undefined ? 0 : Number(match[10])
  const offsetSecond = match[11] === undefined ? 0 : Number(match[11])
  if (year < 1 || month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return false
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  if (day > monthDays[month - 1]!) return false
  return offsetHour <= 15 && offsetMinute <= 59 && offsetSecond <= 59
}

function containsNull(value: unknown): boolean {
  if (typeof value === "string") return value.includes("\0")
  if (Array.isArray(value)) return value.some(containsNull)
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).some(([key, child]) => key.includes("\0") || containsNull(child))
  }
  return false
}

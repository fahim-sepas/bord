import { z } from "zod"

/** Every id we mint is a UUID (v7, so ids sort by creation time). */
export const Id = z.uuid()
export type Id = z.infer<typeof Id>

/** Timestamps cross the wire as ISO-8601 strings, always UTC. */
export const Timestamp = z.iso.datetime({ offset: true })
export type Timestamp = z.infer<typeof Timestamp>

/** A calendar date with no time: `2026-12-31`. */
export const DateOnly = z.iso.date()
export type DateOnly = z.infer<typeof DateOnly>

/**
 * A board message ID: an opaque string from `@vercel/board` (a decimal
 * position on our Postgres board). Never parse it or compare its order.
 */
export const BoardMessageId = z.string().min(1).max(128)
export type BoardMessageId = z.infer<typeof BoardMessageId>

/**
 * A query-string list. Accepts `?state=todo&state=done` and `?state=todo,done`;
 * the SDK always sends the comma form.
 */
export function queryList<T extends z.ZodType>(item: T) {
  return z.preprocess((value) => {
    if (value === undefined || value === null || value === "") return undefined
    const parts = (Array.isArray(value) ? value : [value]).flatMap((v) =>
      String(v).split(",")
    )
    return parts.map((p) => p.trim()).filter(Boolean)
  }, z.array(item).optional())
}

/** A query-string boolean: `true`/`false`/`1`/`0`. */
export const queryBool = z.preprocess((value) => {
  if (value === undefined || value === "") return undefined
  if (value === true || value === "true" || value === "1") return true
  if (value === false || value === "false" || value === "0") return false
  return value
}, z.boolean().optional())

/** Cursor pagination, shared by every list route. */
export const PageQuery = z.object({
  /** Opaque: pass back the `nextCursor` of the previous page. */
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
})
export type PageQuery = z.infer<typeof PageQuery>

export function Page<T extends z.ZodType>(item: T) {
  return z.object({
    items: z.array(item),
    /** Null on the last page. */
    nextCursor: z.string().nullable(),
  })
}
export type Page<T> = { items: T[]; nextCursor: string | null }

export const Ok = z.object({ ok: z.literal(true) })
export type Ok = z.infer<typeof Ok>

/** Every non-2xx answer has this body. */
export const ErrorCode = z.enum([
  "bad_request",
  "unauthorized",
  "forbidden",
  "not_found",
  "conflict",
  "not_implemented",
  "board_error",
  "internal",
])
export type ErrorCode = z.infer<typeof ErrorCode>

export const ApiErrorBody = z.object({
  error: z.object({
    code: ErrorCode,
    message: z.string(),
    /** e.g. zod issues for `bad_request`, board's own code for `board_error`. */
    details: z.unknown().optional(),
  }),
})
export type ApiErrorBody = z.infer<typeof ApiErrorBody>

import type { ApiErrorBody, ErrorCode } from "@bord/contracts"

const STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  not_implemented: 501,
  board_error: 502,
  internal: 500,
}

/** Throw anywhere in a handler; the router turns it into an ApiErrorBody. */
export class ApiError extends Error {
  readonly code: ErrorCode
  readonly status: number
  readonly details: unknown

  constructor(code: ErrorCode, message: string, options: { status?: number; details?: unknown } = {}) {
    super(message)
    this.code = code
    this.status = options.status ?? STATUS[code]
    this.details = options.details
  }

  toBody(): ApiErrorBody {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details === undefined ? {} : { details: this.details }),
      },
    }
  }
}

export const notFound = (what: string) => new ApiError("not_found", `${what} not found`)
export const forbidden = (why: string) => new ApiError("forbidden", why)
export const badRequest = (why: string, details?: unknown) => new ApiError("bad_request", why, { details })

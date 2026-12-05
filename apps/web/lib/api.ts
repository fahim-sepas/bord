import { BordApiError, createBordClient } from "@bord/sdk"

export const api = createBordClient()

export type Api = typeof api

export function isApiError(error: unknown): error is BordApiError {
  return error instanceof BordApiError
}

/** The api answers 501 for routes another workstream hasn't landed yet. */
export function isNotImplemented(error: unknown) {
  return isApiError(error) && error.status === 501
}

export function isUnauthorized(error: unknown) {
  return isApiError(error) && error.status === 401
}

export function errorMessage(error: unknown) {
  if (isNotImplemented(error)) return "This isn't available on the server yet."
  if (error instanceof Error) return error.message
  return "Something went wrong."
}

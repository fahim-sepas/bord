// How the CLI fails: usage mistakes exit 2, everything else exits 1.
import { BordApiError } from "@bord/sdk"

/** Bad arguments: wrong flags, missing values, unknown users. Exit 2. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "UsageError"
  }
}

/** A runtime precondition the caller can fix (no stored claim, no work). Exit 1. */
export class CliError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CliError"
  }
}

/** True when the api answered 501: the route exists but this server is older. */
export function isNotImplemented(error: unknown): boolean {
  return (
    error instanceof BordApiError &&
    (error.status === 501 || error.code === "not_implemented")
  )
}

/** Render an api error as `code: message` (plus details when they help). */
export function formatApiError(error: BordApiError): string {
  if (isNotImplemented(error)) {
    return "not_implemented: not implemented on this server yet"
  }
  const details =
    error.details === undefined ? "" : ` details: ${shortJson(error.details)}`
  return `${error.code}: ${error.message}${details}`
}

function shortJson(value: unknown): string {
  let text: string
  try {
    text = JSON.stringify(value)
  } catch {
    text = String(value)
  }
  return text.length > 500 ? `${text.slice(0, 500)}…` : text
}

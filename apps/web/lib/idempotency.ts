import { BordApiError } from "@bord/sdk"

/**
 * A fresh random Idempotency-Key per logical create. The key is retained only
 * while an ambiguous failure (lost response, timeout, 5xx) might have created
 * the resource, so retrying the same input safely replays that attempt.
 */
function randomKey() {
  const webCrypto = globalThis.crypto
  if (typeof webCrypto?.randomUUID === "function") return webCrypto.randomUUID()
  const bytes = new Uint8Array(16)
  webCrypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
}

/** Canonical JSON so reordered object keys don't look like changed input. */
export function fingerprintInput(value: unknown): string {
  return JSON.stringify(sortValue(value)) ?? "undefined"
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue)
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {}
    const record = value as Record<string, unknown>
    for (const key of Object.keys(record).sort()) {
      const entry = record[key]
      if (entry !== undefined) sorted[key] = sortValue(entry)
    }
    return sorted
  }
  return value
}

/**
 * Whether a failed create may still have committed on the server. Definite
 * client errors (4xx other than 408) mean no resource was created under the key.
 */
export function isAmbiguousCreateError(error: unknown): boolean {
  if (error instanceof BordApiError) {
    return error.status === 408 || error.status >= 500
  }
  return true
}

type PendingKey = {
  idempotencyKey: string
  fingerprint: string
}

/**
 * Pending Idempotency-Keys, scoped by operation and target (e.g. createComment
 * on ISSUE-1). Same input reuses the pending key; changed input rotates it.
 * Call `reset` on success, explicit cancel or a new draft, and `fail` on error.
 */
export class IdempotencyKeys {
  private readonly pending = new Map<string, PendingKey>()
  private readonly generate: () => string

  constructor(generate: () => string = randomKey) {
    this.generate = generate
  }

  key(operation: string, target: string, input: unknown): string {
    const scope = `${operation}\u0000${target}`
    const fingerprint = fingerprintInput(input)
    const existing = this.pending.get(scope)
    if (existing?.fingerprint === fingerprint) return existing.idempotencyKey
    const idempotencyKey = this.generate()
    this.pending.set(scope, { idempotencyKey, fingerprint })
    return idempotencyKey
  }

  /** Drop the pending key: success, explicit cancel, new draft or definite failure. */
  reset(operation: string, target: string): void {
    this.pending.delete(`${operation}\u0000${target}`)
  }

  /** Keep the key only for ambiguous failures; rotate it for definite ones. */
  fail(error: unknown, operation: string, target: string): void {
    if (!isAmbiguousCreateError(error)) this.reset(operation, target)
  }

  /** Drop every scope, e.g. when a dialog closes or a draft is discarded. */
  clear(): void {
    this.pending.clear()
  }
}

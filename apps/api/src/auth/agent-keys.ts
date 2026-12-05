import { createHash, randomBytes } from "node:crypto"

const PREFIX = "bord_ak_"

/** A new agent key: plaintext (shown once), its display prefix, and the hash we store. */
export function generateAgentKey() {
  const key = PREFIX + randomBytes(32).toString("base64url")
  return { key, prefix: key.slice(0, PREFIX.length + 4), hashedKey: hashAgentKey(key) }
}

/** Keys are 256 random bits, so a plain SHA-256 is enough (no slow hash needed). */
export function hashAgentKey(key: string): string {
  return createHash("sha256").update(key).digest("hex")
}

export function looksLikeAgentKey(value: string): boolean {
  return value.startsWith(PREFIX)
}

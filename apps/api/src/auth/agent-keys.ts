import { createHash, randomBytes } from "node:crypto"
import { agentKeys, type Db, users } from "@bord/db"
import { and, eq, isNull } from "drizzle-orm"
import { ApiError } from "../http/errors.ts"
import type { Actor } from "./types.ts"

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

/**
 * `Authorization: Bearer <agent key>` → the agent, acting via its owner.
 * Returns null when there is no Authorization header; throws on a bad one.
 * Every auth provider resolves agents this way.
 */
export async function authenticateAgentKey(db: Db, request: Request): Promise<Actor | null> {
  const authorization = request.headers.get("authorization")
  if (!authorization) return null
  const match = /^Bearer\s+(\S+)$/i.exec(authorization)
  if (!match) throw new ApiError("unauthorized", "Authorization must be `Bearer <agent key>`")
  const [row] = await db
    .select({ key: agentKeys, owner: users })
    .from(agentKeys)
    .innerJoin(users, eq(agentKeys.ownerUserId, users.id))
    .where(and(eq(agentKeys.hashedKey, hashAgentKey(match[1]!)), isNull(agentKeys.revokedAt)))
  if (!row) throw new ApiError("unauthorized", "unknown or revoked agent key")
  if (row.owner.deactivatedAt) throw new ApiError("unauthorized", "the key's owner is deactivated")
  // Best effort, at most once a minute per key.
  const stale = !row.key.lastUsedAt || Date.now() - row.key.lastUsedAt.getTime() > 60_000
  if (stale) {
    void db
      .update(agentKeys)
      .set({ lastUsedAt: new Date() })
      .where(eq(agentKeys.id, row.key.id))
      .catch(() => {})
  }
  return {
    kind: "agent",
    agentKeyId: row.key.id,
    agentName: row.key.name,
    owner: row.owner,
    projectScope: row.key.projectId,
  }
}

import { createHash } from "node:crypto"
import { createRequests, nextMessageId, type Tx, uuidv7 } from "@bord/db"
import { eq } from "drizzle-orm"
import type { Actor } from "../auth/types.ts"
import { ApiError, badRequest } from "../http/errors.ts"

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

/** A competing insert waits for the winner to commit or roll back. The resource
 * and reservation are created in the same transaction. Replays never return secrets. */
export async function reserveCreate(
  tx: Tx,
  actor: Actor,
  operation: "issue" | "task" | "comment",
  parent: string,
  body: unknown,
  requestKey?: string
) {
  if (requestKey === undefined) return undefined
  if (!requestKey.trim() || requestKey.length > 128) throw badRequest("invalid Idempotency-Key")
  const principal = actor.kind === "user" ? actor.user.id : actor.agentKeyId
  const key = digest([actor.kind, principal, operation, requestKey])
  const fingerprint = digest([parent, body])
  const resourceId = operation === "issue" ? uuidv7() : await nextMessageId(tx)
  const [created] = await tx
    .insert(createRequests)
    .values({ key, fingerprint, resourceId })
    .onConflictDoNothing()
    .returning({ id: createRequests.resourceId })
  if (created) return { id: resourceId, replay: false }
  const [existing] = await tx.select().from(createRequests).where(eq(createRequests.key, key))
  if (existing?.fingerprint !== fingerprint) {
    throw new ApiError("conflict", "Idempotency-Key was already used for another request")
  }
  return { id: existing.resourceId, replay: true }
}

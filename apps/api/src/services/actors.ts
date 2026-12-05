import { type ActorRef, boardActorId, parseBoardActorId } from "@bord/contracts"
import { type Db, users } from "@bord/db"
import { inArray } from "drizzle-orm"
import type { Actor } from "../auth/types.ts"
import { actorUser } from "../auth/types.ts"

type UserLike = { id: string; username: string; displayName: string }

/** The display form of an actor: a person, or "<agent> via <owner>". */
export function actorRef(user: UserLike, agent?: { id: string | null; name: string } | null): ActorRef {
  if (!agent) {
    return {
      kind: "user",
      userId: user.id,
      username: user.username,
      displayName: user.displayName,
      boardActorId: boardActorId(user.id),
    }
  }
  return {
    kind: "agent",
    agentKeyId: agent.id,
    agentName: agent.name,
    ownerUserId: user.id,
    ownerUsername: user.username,
    displayName: `${agent.name} via ${user.username}`,
    boardActorId: boardActorId(user.id, agent.name),
  }
}

export function actorRefOf(actor: Actor): ActorRef {
  return actorRef(actorUser(actor), actor.kind === "agent" ? { id: actor.agentKeyId, name: actor.agentName } : null)
}

/** The fields to store for "who did this" on our rows. */
export function actorColumns(actor: Actor) {
  return {
    userId: actorUser(actor).id,
    agentKeyId: actor.kind === "agent" ? actor.agentKeyId : null,
    agentName: actor.kind === "agent" ? actor.agentName : null,
  }
}

/**
 * Resolves board actor ids (`bord:user:<id>+claude`) to ActorRefs in one
 * query. Ids that aren't ours (board's own code, syncs) map to null.
 */
export async function resolveBoardActors(db: Db, ids: Iterable<string>): Promise<Map<string, ActorRef | null>> {
  const parsed = new Map([...new Set(ids)].map((id) => [id, parseBoardActorId(id)] as const))
  const userIds = [...new Set([...parsed.values()].flatMap((p) => (p ? [p.userId] : [])))]
  const found = userIds.length
    ? await db.select().from(users).where(inArray(users.id, userIds))
    : []
  const byId = new Map(found.map((u) => [u.id, u]))
  const out = new Map<string, ActorRef | null>()
  for (const [id, p] of parsed) {
    const user = p && byId.get(p.userId)
    out.set(id, user ? actorRef(user, p.agentName ? { id: null, name: p.agentName } : null) : null)
  }
  return out
}

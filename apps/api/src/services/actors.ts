import { type ActorRef, boardActorId } from "@bord/contracts"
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

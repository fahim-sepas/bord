import { z } from "zod"
import { Id } from "./common.ts"

/**
 * Who did something, as clients see it. A person acts as themselves; an agent
 * always acts *for* a person (the owner of its agent key) and is shown as
 * "claude via ronin".
 *
 * The stable boardActorId identifies the person or named agent across key changes.
 */
export const UserActorRef = z.object({
  kind: z.literal("user"),
  userId: Id,
  username: z.string(),
  displayName: z.string(),
  boardActorId: z.string(),
})
export type UserActorRef = z.infer<typeof UserActorRef>

export const AgentActorRef = z.object({
  kind: z.literal("agent"),
  /** Null when the key was deleted or the actor was imported. */
  agentKeyId: Id.nullable(),
  agentName: z.string(),
  ownerUserId: Id,
  ownerUsername: z.string(),
  /** "claude via ronin" */
  displayName: z.string(),
  boardActorId: z.string(),
})
export type AgentActorRef = z.infer<typeof AgentActorRef>

/**
 * bord itself, for writes no person or agent made: derived state changes and
 * automatic task transitions (`task.ready` when a dependency completes, lease expiry).
 * Rendered as "bord".
 */
export const SystemActorRef = z.object({
  kind: z.literal("system"),
  /** Stable machine name, e.g. "bord". */
  name: z.string(),
  /** What people read, e.g. "bord". */
  displayName: z.string(),
})
export type SystemActorRef = z.infer<typeof SystemActorRef>

export const ActorRef = z.discriminatedUnion("kind", [
  UserActorRef,
  AgentActorRef,
  SystemActorRef,
])
export type ActorRef = z.infer<typeof ActorRef>

/** The actor for bord's own writes: derived issue state and automatic task transitions. */
export const BORD_SYSTEM_ACTOR: SystemActorRef = {
  kind: "system",
  name: "bord",
  displayName: "bord",
}

/** Agent names are public profile names: a letter, then up to 31 letters, digits or hyphens. */
export const AgentName = z
  .string()
  .regex(
    /^[a-zA-Z][a-zA-Z0-9-]{0,31}$/,
    "a letter, then up to 31 letters, digits or hyphens"
  )

/** Principal scheme for our people. Never registered by a sync. */
export const BOARD_USER_PREFIX = "bord:user:"

/** `bord:user:<userId>` for a person, `bord:user:<ownerId>+<agent>` for an agent. */
export function boardActorId(userId: string, agentName?: string | null) {
  return `${BOARD_USER_PREFIX}${userId}${agentName ? `+${agentName.toLowerCase()}` : ""}`
}

/** The inverse of `boardActorId`. Null for actors that aren't ours. */
export function parseBoardActorId(
  id: string
): { userId: string; agentName: string | null } | null {
  if (!id.startsWith(BOARD_USER_PREFIX)) return null
  const rest = id.slice(BOARD_USER_PREFIX.length)
  const plus = rest.indexOf("+")
  if (plus === -1) return { userId: rest, agentName: null }
  return { userId: rest.slice(0, plus), agentName: rest.slice(plus + 1) }
}

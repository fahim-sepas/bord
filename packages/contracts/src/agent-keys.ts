import { z } from "zod"
import { AgentName } from "./actors.ts"
import { Id, queryBool, Timestamp } from "./common.ts"

/**
 * A human-owned credential for an agent. The agent acts as "<name> via <owner>".
 * The plaintext key is shown once, at creation; only its hash is stored.
 */
export const AgentKey = z.object({
  id: Id,
  name: AgentName,
  ownerUserId: Id,
  /** Restricts the key to one project. Null: every project. */
  projectId: Id.nullable(),
  /** First characters of the key, for recognising it: `bord_ak_1a2b`. */
  prefix: z.string(),
  createdAt: Timestamp,
  lastUsedAt: Timestamp.nullable(),
  revokedAt: Timestamp.nullable(),
})
export type AgentKey = z.infer<typeof AgentKey>

export const CreateAgentKey = z.object({
  name: AgentName,
  projectId: Id.nullable().default(null),
  /** Admins only: create the key for another user. Default: the caller. */
  ownerUserId: Id.optional(),
})
export type CreateAgentKey = z.input<typeof CreateAgentKey>

export const CreatedAgentKey = AgentKey.extend({
  /** Plaintext, shown only in this answer. Send as `Authorization: Bearer <key>`. */
  key: z.string(),
})
export type CreatedAgentKey = z.infer<typeof CreatedAgentKey>

export const AgentKeyListQuery = z.object({
  /** Admins: every user's keys. Default: the caller's own. */
  all: queryBool,
  revoked: queryBool,
})
export type AgentKeyListQuery = z.input<typeof AgentKeyListQuery>

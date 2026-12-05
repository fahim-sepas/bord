import { z } from "zod"
import { ActorRef } from "./actors.ts"
import { Id, Timestamp } from "./common.ts"

/** Admin: projects, members, any agent key, webhooks, hard delete. Member: everything else. */
export const Role = z.enum(["admin", "member"])
export type Role = z.infer<typeof Role>

export const Username = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,31}$/, "lowercase letters, digits, _ and -")

export const User = z.object({
  id: Id,
  username: Username,
  displayName: z.string(),
  email: z.email().nullable(),
  role: Role,
  avatarUrl: z.url().nullable(),
  createdAt: Timestamp,
})
export type User = z.infer<typeof User>

/** `GET /api/v1/me`: who the request acts as, and the human accountable for it. */
export const Me = z.object({
  actor: ActorRef,
  /** The person: the caller, or the owner of the caller's agent key. */
  user: User,
  /** For an agent key restricted to one project. Null otherwise. */
  projectScope: Id.nullable(),
})
export type Me = z.infer<typeof Me>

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
  /**
   * Set while an admin has deactivated the person: they can't sign in and
   * their agent keys stop working. Pickers should leave them out; existing
   * references (assignees, authors) still resolve.
   */
  deactivatedAt: Timestamp.nullable(),
  createdAt: Timestamp,
})
export type User = z.infer<typeof User>

/**
 * Admin: add a person. A one-time password is generated and returned once
 * (`UserPassword`); they change it under Settings → Account.
 */
export const CreateUser = z.object({
  username: z.preprocess((v) => (typeof v === "string" ? v.trim().toLowerCase() : v), Username),
  displayName: z.string().trim().min(1).max(120),
  email: z.preprocess((v) => (typeof v === "string" ? v.trim().toLowerCase() : v), z.email()),
  role: Role.default("member"),
})
export type CreateUser = z.input<typeof CreateUser>

/**
 * Admin edit. The username is permanent (board handles and mentions use it).
 * A change that would leave no active admin (demoting or deactivating the last
 * one) answers 409; admins can't deactivate themselves. Deactivating signs the
 * person out everywhere; reactivating restores their agent keys.
 */
export const UpdateUser = z
  .object({
    displayName: z.string().trim().min(1).max(120),
    email: z.preprocess((v) => (typeof v === "string" ? v.trim().toLowerCase() : v), z.email()),
    role: Role,
    deactivated: z.boolean(),
  })
  .partial()
export type UpdateUser = z.input<typeof UpdateUser>

/** A person and their new one-time password: shown only in this answer. */
export const UserPassword = z.object({
  user: User,
  password: z.string(),
})
export type UserPassword = z.infer<typeof UserPassword>

/** `GET /api/v1/me`: who the request acts as, and the human accountable for it. */
export const Me = z.object({
  actor: ActorRef,
  /** The person: the caller, or the owner of the caller's agent key. */
  user: User,
  /** For an agent key restricted to one project. Null otherwise. */
  projectScope: Id.nullable(),
})
export type Me = z.infer<typeof Me>

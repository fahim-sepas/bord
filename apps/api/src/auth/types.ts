import type { UserRow } from "@bord/db"

/**
 * Who a request acts as, resolved by the AuthProvider. Everything downstream
 * (our handlers, board) works from this, never from raw headers.
 */
export type Actor =
  | { kind: "user"; user: UserRow }
  | {
      kind: "agent"
      agentKeyId: string
      /** Board profile name, as the key was created ("claude"). */
      agentName: string
      /** The accountable human: the key's owner. */
      owner: UserRow
      /** Restricts the agent to one project; null for all. */
      projectScope: string | null
    }

/** The human behind an actor: the person, or the agent key's owner. */
export function actorUser(actor: Actor): UserRow {
  return actor.kind === "user" ? actor.user : actor.owner
}

export function isAdmin(actor: Actor): boolean {
  return actor.kind === "user" && actor.user.role === "admin"
}

/**
 * Resolves a request to an Actor. Two implementations: `BetterAuthProvider`
 * (passwords and sessions; agent keys) and `MockAuthProvider` (dev/test).
 *
 * - Return null when the request carries no credentials at all.
 * - Throw ApiError("unauthorized") when it carries credentials that fail.
 */
export interface AuthProvider {
  readonly name: "better-auth" | "mock"
  /** Whether people can create their own account. */
  readonly signUp: boolean
  authenticate(request: Request): Promise<Actor | null>
  /** Serves the provider's own endpoints under /api/auth/* (sign-in, sign-out, …), if it has any. */
  handler?(request: Request): Promise<Response>
}

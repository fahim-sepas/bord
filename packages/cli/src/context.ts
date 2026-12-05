// What a command handler gets: a client, the resolved config, output sinks,
// and lazily loaded helpers (the user directory, claim storage).
import type { User } from "@bord/contracts"
import type { BordClient } from "@bord/sdk"
import type { ClaimStore } from "./claims.ts"
import type { CliConfig } from "./config.ts"
import { UsageError } from "./errors.ts"

export type UserDirectory = {
  all: User[]
  byId: Map<string, User>
  byName: Map<string, User>
}

export type Context = {
  client: BordClient
  config: CliConfig
  json: boolean
  /** Print one line (or a multi-line block). */
  out: (text: string) => void
  /** Print a warning or error line. */
  err: (text: string) => void
  /** Read stdin, e.g. for `--description -`. */
  input: () => Promise<string>
  now: () => number
  claims: ClaimStore
  /** Every person, loaded once per process (the team is small). */
  users: () => Promise<UserDirectory>
  /** `me` | `none` | username or user id → a user id, or null. */
  resolveUserId: (ref: string) => Promise<string | null>
}

export type CreateContextInput = {
  client: BordClient
  config: CliConfig
  out: (text: string) => void
  err: (text: string) => void
  input: () => Promise<string>
  now: () => number
  claims: ClaimStore
}

export function createContext(input: CreateContextInput): Context {
  const { client, config } = input
  let directory: Promise<UserDirectory> | null = null

  function users(): Promise<UserDirectory> {
    directory ??= loadUsers(client)
    return directory
  }

  async function resolveUserId(ref: string): Promise<string | null> {
    const value = ref.trim()
    if (value === "" || value === "none") return null
    if (value === "me") return (await client.me()).user.id
    const { byId, byName } = await users()
    const byIdMatch = byId.get(value)
    if (byIdMatch) return byIdMatch.id
    const byNameMatch = byName.get(value.toLowerCase())
    if (byNameMatch) return byNameMatch.id
    throw new UsageError(
      `unknown user "${value}": use a username, a user id, "me", or "none"`
    )
  }

  return {
    client,
    config,
    json: config.json,
    out: input.out,
    err: input.err,
    input: input.input,
    now: input.now,
    claims: input.claims,
    users,
    resolveUserId,
  }
}

async function loadUsers(client: BordClient): Promise<UserDirectory> {
  const page = await client.users.list()
  const all = page.items
  const byId = new Map<string, User>()
  const byName = new Map<string, User>()
  for (const user of all) {
    byId.set(user.id, user)
    byName.set(user.username.toLowerCase(), user)
  }
  return { all, byId, byName }
}

/** A `NameLookup` (for table formatting) over an already loaded directory. */
export function nameLookup(
  directory: UserDirectory
): (userId: string | null) => string {
  return (userId) =>
    userId ? (directory.byId.get(userId)?.username ?? userId) : "—"
}

// Resolve where the API lives and who we act as, from flags and the environment.
import { UsageError } from "./errors.ts"

export type Env = Record<string, string | undefined>

export type CliConfig = {
  /** API origin, no trailing slash. */
  url: string
  /** Agent key: sent as `Authorization: Bearer`. */
  agentKey?: string
  /** Person (username or id): sent as `x-bord-user` (dev mock auth). */
  userId?: string
  json: boolean
}

export type ConfigInput = {
  env: Env
  flagUrl?: string
  flagUser?: string
  json?: boolean
}

/**
 * Precedence:
 * - URL: `--url` > `BORD_URL` > http://localhost:4000.
 * - Identity: `--as-user` > `BORD_AGENT_KEY` > `BORD_USER`.
 *   `--as-user` is explicit, so it suppresses an agent key from the env.
 */
export function resolveConfig(input: ConfigInput): CliConfig {
  const rawUrl = (
    input.flagUrl ??
    input.env.BORD_URL ??
    "http://localhost:4000"
  ).trim()
  const url = rawUrl.replace(/\/+$/, "")
  if (!/^https?:\/\/[^\s]+$/.test(url)) {
    throw new UsageError(
      `invalid API URL "${rawUrl}": use an http(s) origin, e.g. http://localhost:4000`
    )
  }

  const asUser = input.flagUser?.trim()
  const envAgentKey = input.env.BORD_AGENT_KEY?.trim()
  const envUser = input.env.BORD_USER?.trim()

  const agentKey = asUser ? undefined : envAgentKey || undefined
  const userId = asUser || (!agentKey ? envUser : undefined) || undefined

  if (!agentKey && !userId) {
    throw new UsageError(
      "no credentials: set BORD_AGENT_KEY (agents) or BORD_USER (people), or pass --as-user <username>"
    )
  }

  return {
    url,
    ...(agentKey ? { agentKey } : {}),
    ...(userId ? { userId } : {}),
    json: input.json === true,
  }
}

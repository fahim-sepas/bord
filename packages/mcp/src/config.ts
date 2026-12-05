/** Config for the bord MCP server: where the API is and which agent key to use. */
export type BordMcpConfig = {
  /** bord API origin, without a trailing slash. */
  baseUrl: string
  /** A bord agent key (`bord_ak_…`). The agent acts as its owner ("claude via ronin"). */
  agentKey: string
}

export const DEFAULT_BORD_URL = "http://localhost:4000"

/**
 * Read config from the environment.
 *
 * `BORD_URL` defaults to {@link DEFAULT_BORD_URL}; `BORD_AGENT_KEY` is required
 * because every bord request must be authenticated as an agent.
 */
export function readConfig(env: NodeJS.ProcessEnv = process.env): BordMcpConfig {
  const agentKey = env.BORD_AGENT_KEY?.trim()
  if (!agentKey) {
    throw new Error(
      "BORD_AGENT_KEY is required. Ask a bord admin to create an agent key for you, " +
        "then set BORD_AGENT_KEY=bord_ak_… (and optionally BORD_URL) in the MCP server's environment."
    )
  }
  const baseUrl = (env.BORD_URL?.trim() || DEFAULT_BORD_URL).replace(/\/+$/, "")
  return { baseUrl, agentKey }
}

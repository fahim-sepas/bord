/** Config for the bord MCP server: where the API is and which agent key to use. */
export type BordMcpConfig = {
  /** bord API origin, without a trailing slash. */
  baseUrl: string
  /** A bord agent key (`bord_ak_…`). The agent acts as its owner ("claude via ronin"). */
  agentKey: string
  /** bord web app origin for links people open, without a trailing slash. */
  webUrl: string
}

export const DEFAULT_BORD_URL = "http://localhost:4000"
/** Where `pnpm dev` serves the web app next to {@link DEFAULT_BORD_URL}. */
export const DEFAULT_BORD_WEB_URL = "http://localhost:3000"

/**
 * Read config from the environment.
 *
 * `BORD_URL` defaults to {@link DEFAULT_BORD_URL}; `BORD_WEB_URL` (for links people
 * open) defaults to the web app beside it; `BORD_AGENT_KEY` is required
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
  // The web app proxies /api to the api, so a deployed BORD_URL is usually the
  // web origin too; only the dev default runs the two on different ports.
  const webUrl = (
    env.BORD_WEB_URL?.trim() ||
    (baseUrl === DEFAULT_BORD_URL ? DEFAULT_BORD_WEB_URL : baseUrl)
  ).replace(/\/+$/, "")
  return { baseUrl, agentKey, webUrl }
}

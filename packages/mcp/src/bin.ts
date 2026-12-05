#!/usr/bin/env -S tsx
// Stdio entry point: `pnpm --filter @bord/mcp start` or the `bord-mcp` bin.
// stdout is the MCP wire, so every log line goes to stderr.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { createBordMcpServerFromEnv } from "./server.ts"

async function main(): Promise<void> {
  const { server, config } = createBordMcpServerFromEnv()
  const transport = new StdioServerTransport()
  await server.connect(transport)
  console.error(`bord mcp: connected to ${config.baseUrl} over stdio`)

  let stopping = false
  const shutdown = (signal: string) => {
    if (stopping) return
    stopping = true
    console.error(`bord mcp: ${signal}, closing`)
    void server.close().finally(() => process.exit(0))
  }
  process.on("SIGINT", () => shutdown("SIGINT"))
  process.on("SIGTERM", () => shutdown("SIGTERM"))
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  console.error(`bord mcp failed to start: ${message}`)
  process.exit(1)
})

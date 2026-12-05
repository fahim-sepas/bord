#!/usr/bin/env node
// Launcher for the source-consumed TypeScript server, using the workspace's tsx.
// Runs `tsx src/bin.ts` with stdio inherited, so the MCP transport owns stdin/stdout.
import { spawn } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const entry = join(here, "..", "src", "bin.ts")

let tsxCli
try {
  // Resolve tsx from this package (a workspace devDependency), not from cwd.
  tsxCli = fileURLToPath(import.meta.resolve("tsx/cli"))
} catch {
  console.error(
    "bord-mcp: tsx is not installed. Run `pnpm install` in the bord repo first."
  )
  process.exit(1)
}

const child = spawn(process.execPath, [tsxCli, entry], {
  stdio: "inherit",
  env: process.env,
})

child.on("error", (error) => {
  console.error(`bord-mcp: failed to start: ${error.message}`)
  process.exit(1)
})
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal)
  else process.exit(code ?? 1)
})

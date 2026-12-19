#!/usr/bin/env node
/**
 * Convenience wrapper for the snapshot importer in packages/db. The importer
 * itself has no dependency on @vercel/board; this wrapper only resolves the
 * workspace source path when run from tools/board-export.
 */
import { runImportCli } from "../../packages/db/src/import-board.ts"

runImportCli(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error)
  process.exitCode = 1
})

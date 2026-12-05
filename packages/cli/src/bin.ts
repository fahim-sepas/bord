#!/usr/bin/env -S tsx
// The `bord` binary: run CLI, set the exit code.
import { runCli } from "./main.ts"

process.exitCode = await runCli(process.argv.slice(2))

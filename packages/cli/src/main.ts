// Entry point (the bin calls runCli): parse, build a client, run one command.
// Everything is injected so tests can drive the CLI with a mocked fetch.
import { BordApiError, createBordClient } from "@bord/sdk"
import { parseCommandArgs, resolveCommand, splitGlobals } from "./args.ts"
import { claimIdentity, createClaimStore, defaultClaimsFile } from "./claims.ts"
import { commands } from "./commands/index.ts"
import { resolveConfig } from "./config.ts"
import { createContext } from "./context.ts"
import { CliError, formatApiError, UsageError } from "./errors.ts"
import { renderCommandHelp, renderRootHelp } from "./help.ts"

export const VERSION = "0.0.1"

export type CliIO = {
  env?: Record<string, string | undefined>
  fetch?: typeof fetch
  /** Receives one line (or a multi-line block) at a time. */
  stdout?: (text: string) => void
  stderr?: (text: string) => void
  readStdin?: () => Promise<string>
  now?: () => number
}

/** Run the CLI; returns the process exit code (0, 1, or 2). */
export async function runCli(argv: string[], io: CliIO = {}): Promise<number> {
  const env = io.env ?? process.env
  const stdout =
    io.stdout ?? ((text: string) => process.stdout.write(`${text}\n`))
  const stderr =
    io.stderr ?? ((text: string) => process.stderr.write(`${text}\n`))
  const now = io.now ?? Date.now

  let hint = "bord --help"
  let baseUrl = ""

  try {
    const { globals, tokens } = splitGlobals(argv)

    if (globals.version) {
      stdout(VERSION)
      return 0
    }
    if (tokens.length === 0) {
      stdout(renderRootHelp(commands))
      return 0
    }

    const { command, rest } = resolveCommand(tokens, commands)
    hint = `bord ${command.path.join(" ")} --help`
    if (globals.help || !command.run) {
      stdout(renderCommandHelp(command, commands))
      return 0
    }

    const args = parseCommandArgs(command, rest)
    const config = resolveConfig({
      env,
      ...(globals.url === undefined ? {} : { flagUrl: globals.url }),
      ...(globals.asUser === undefined ? {} : { flagUser: globals.asUser }),
      json: globals.json,
    })
    baseUrl = config.url

    const client = createBordClient({
      baseUrl: config.url,
      ...(config.agentKey ? { agentKey: config.agentKey } : {}),
      ...(config.userId ? { userId: config.userId } : {}),
      ...(io.fetch ? { fetch: io.fetch } : {}),
    })
    const claims = createClaimStore({
      file: defaultClaimsFile(env),
      url: config.url,
      identity: claimIdentity(config),
      now,
    })
    const ctx = createContext({
      client,
      config,
      out: stdout,
      err: stderr,
      input: io.readStdin ?? readStdin,
      now,
      claims,
    })

    await command.run(ctx, args)
    return 0
  } catch (error) {
    return report(error, { stderr, hint, baseUrl })
  }
}

function report(
  error: unknown,
  target: {
    stderr: (text: string) => void
    hint: string
    baseUrl: string
  }
): number {
  const { stderr, hint, baseUrl } = target

  if (error instanceof UsageError) {
    stderr(`error: ${error.message}`)
    stderr(`Run "${hint}" for usage.`)
    return 2
  }
  if (error instanceof BordApiError) {
    stderr(formatApiError(error))
    return 1
  }
  if (error instanceof CliError) {
    stderr(`error: ${error.message}`)
    return 1
  }

  const message = error instanceof Error ? error.message : String(error)
  const cause =
    error instanceof Error && error.cause instanceof Error
      ? error.cause.message
      : ""
  if (
    /fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i.test(`${message} ${cause}`)
  ) {
    stderr(`error: cannot reach ${baseUrl || "the API"}: ${cause || message}`)
    return 1
  }

  stderr(`error: ${message}`)
  return 1
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk as Uint8Array))
  }
  return Buffer.concat(chunks).toString("utf8")
}

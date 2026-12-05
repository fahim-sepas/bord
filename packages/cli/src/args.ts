// A small, explicit command/option model on top of node:util parseArgs.
// It gives every command the same validation and the same `--help` shape,
// which matters because agents read this output more than people do.
import { parseArgs } from "node:util"
import type { Context } from "./context.ts"
import { UsageError } from "./errors.ts"

export type OptionType = "string" | "boolean"

export type OptionSpec = {
  /** `--state` */
  name: string
  /** parseArgs key, e.g. `state`. */
  key: string
  short?: string
  type: OptionType
  /** Repeatable: `--label a=b --label c=d`. */
  multiple?: boolean
  /** `<states>` in help. */
  valueName?: string
  description: string
}

export type PositionalSpec = {
  name: string
  description: string
  required?: boolean
  /** Last positional: takes the remaining words (joined by the handler). */
  variadic?: boolean
}

export type HandlerArgs = {
  values: Record<string, unknown>
  positionals: string[]
}

export type Command = {
  path: string[]
  summary: string
  /** Extra paragraphs for `--help` (workflow, gotchas). */
  details?: string[]
  positionals?: PositionalSpec[]
  options?: OptionSpec[]
  examples?: string[]
  /** Absent on group nodes (`bord issues`), which only show help. */
  run?: (ctx: Context, args: HandlerArgs) => Promise<void>
}

export function opt(
  name: string,
  description: string,
  extra: Partial<Omit<OptionSpec, "name" | "key" | "description">> = {}
): OptionSpec {
  return { name, key: optionKey(name), type: "string", description, ...extra }
}

export function flag(
  name: string,
  description: string,
  extra: Partial<Omit<OptionSpec, "name" | "key" | "description">> = {}
): OptionSpec {
  return { name, key: optionKey(name), type: "boolean", description, ...extra }
}

function optionKey(name: string): string {
  // parseArgs keys are the literal option names, dashes included.
  return name.replace(/^--?/, "")
}

export type Globals = {
  url?: string
  asUser?: string
  json: boolean
  help: boolean
  version: boolean
}

/**
 * Pull out flags that are valid anywhere (`--url`, `--as-user`, `--json`,
 * `--help`, `--version`) so `bord --json issues list` and
 * `bord issues list --json` both work. Everything after `--` is positional.
 */
export function splitGlobals(argv: string[]): {
  globals: Globals
  tokens: string[]
} {
  const globals: Globals = { json: false, help: false, version: false }
  const tokens: string[] = []

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? ""
    if (arg === "--") {
      tokens.push(...argv.slice(index))
      break
    }
    if (arg === "-h" || arg === "--help") {
      globals.help = true
      continue
    }
    if (arg === "-V" || arg === "--version") {
      globals.version = true
      continue
    }
    if (arg === "--json") {
      globals.json = true
      continue
    }
    if (arg === "--url" || arg === "--as-user") {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith("-")) {
        throw new UsageError(`${arg} needs a value`)
      }
      if (arg === "--url") globals.url = value
      else globals.asUser = value
      index++
      continue
    }
    if (arg.startsWith("--url=")) {
      globals.url = arg.slice("--url=".length)
      continue
    }
    if (arg.startsWith("--as-user=")) {
      globals.asUser = arg.slice("--as-user=".length)
      continue
    }
    tokens.push(arg)
  }

  return { globals, tokens }
}

/** Longest matching command path; group nodes reject unknown subcommands. */
export function resolveCommand(
  tokens: string[],
  commands: Command[]
): { command: Command; rest: string[] } {
  const words: string[] = []
  for (const token of tokens) {
    if (token.startsWith("-")) break
    words.push(token)
  }

  const deepest = Math.min(words.length, 2)
  for (let length = deepest; length >= 1; length--) {
    const path = words.slice(0, length)
    const match = commands.find(
      (command) =>
        command.path.length === length &&
        command.path.every((word, index) => word === path[index])
    )
    if (!match) continue

    const rest = tokens.slice(length)
    if (!match.run && rest.length > 0) {
      const word = rest.find((token) => !token.startsWith("-"))
      throw new UsageError(
        word === undefined
          ? `unknown option "${rest[0]}" for "bord ${match.path.join(" ")}"`
          : `unknown subcommand "${word}" for "bord ${match.path.join(" ")}"`
      )
    }
    return { command: match, rest }
  }

  const first = words[0]
  throw new UsageError(
    first === undefined ? "missing command" : `unknown command "${first}"`
  )
}

/** parseArgs + positional validation, mapped to friendly usage errors. */
export function parseCommandArgs(
  command: Command,
  tokens: string[]
): HandlerArgs {
  const options: Record<
    string,
    { type: OptionType; multiple?: boolean; short?: string }
  > = {}
  for (const spec of command.options ?? []) {
    options[spec.key] = {
      type: spec.type,
      ...(spec.multiple ? { multiple: true } : {}),
      ...(spec.short ? { short: spec.short } : {}),
    }
  }

  let parsed: { values: Record<string, unknown>; positionals: string[] }
  try {
    parsed = parseArgs({
      args: tokens,
      options,
      allowPositionals: true,
      strict: true,
    }) as unknown as typeof parsed
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new UsageError(message.replace(/\. To specify.*$/s, ""))
  }

  validatePositionals(command, parsed.positionals)
  return parsed
}

function validatePositionals(command: Command, got: string[]): void {
  const specs = command.positionals ?? []
  const required = specs.filter((spec) => spec.required).length
  if (got.length < required) {
    const missing = specs[got.length]
    throw new UsageError(`missing argument <${missing?.name ?? "argument"}>`)
  }
  const variadic = specs.some((spec) => spec.variadic)
  if (!variadic && got.length > specs.length) {
    throw new UsageError(`unexpected argument "${got[specs.length]}"`)
  }
}

// ── reading parsed values ──────────────────────────────────────────────────

export function argString(args: HandlerArgs, key: string): string | undefined {
  const value = args.values[key]
  if (value === undefined) return undefined
  if (Array.isArray(value)) {
    const last = value.at(-1)
    return last === undefined ? undefined : String(last)
  }
  return String(value)
}

/** A repeatable option, flattened. */
export function argStrings(args: HandlerArgs, key: string): string[] {
  const value = args.values[key]
  if (value === undefined) return []
  return (Array.isArray(value) ? value : [value]).map(String)
}

/** Repeatable + comma-separated: `--state todo,in_progress`. */
export function argCsv(args: HandlerArgs, key: string): string[] {
  return argStrings(args, key)
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter((value) => value !== "")
}

export function argBool(args: HandlerArgs, key: string): boolean {
  return args.values[key] === true
}

export function argInteger(
  args: HandlerArgs,
  key: string,
  optionName: string
): number | undefined {
  const raw = argString(args, key)
  if (raw === undefined || raw === "") return undefined
  const value = Number(raw)
  if (!Number.isInteger(value)) {
    throw new UsageError(`${optionName} must be a whole number, got "${raw}"`)
  }
  return value
}

/** The nth positional, guaranteed by positional validation when required. */
export function positional(args: HandlerArgs, index: number): string {
  return args.positionals[index] ?? ""
}

/** Words after the nth positional, joined (quoted or bare multi-word text). */
export function positionalText(args: HandlerArgs, from: number): string {
  return args.positionals.slice(from).join(" ").trim()
}

// `bord --help` and `bord <command> --help`. Written for agents: they say what
// the command does *and* how it fits the claim → work → complete/block loop.
import { DEFAULT_LEASE_SECONDS } from "@bord/contracts"
import type { Command, OptionSpec } from "./args.ts"
import { table } from "./output.ts"

const GLOBAL_OPTIONS: Array<[string, string]> = [
  ["--url <url>", "API base URL (default: $BORD_URL or http://localhost:4000)"],
  [
    "--as-user <name>",
    "Act as this person (dev mock auth; suppresses $BORD_AGENT_KEY)",
  ],
  ["--json", "Print the raw JSON response instead of aligned text"],
  ["--help, -h", "Show help (per command: bord <command> --help)"],
  ["--version, -V", "Print the CLI version"],
]

const AUTH = [
  "Credentials",
  "  Agents: set BORD_AGENT_KEY (create a key in the web UI; keys can be scoped to one project).",
  "  People: set BORD_USER=<username> (dev mock auth), or pass --as-user <username>.",
  '  An agent is shown as "claude via ronin": its name, via its owner.',
]

const WORKFLOW = [
  "Agent workflow",
  "  1. Find work    bord issues list --assignee me --state todo",
  "                  bord tasks list API-12 --state ready",
  "  2. Claim it     bord tasks claim <taskId>    (or: bord tasks claim-next --issue API-12)",
  "  3. Do the work  ... commit, run tests ...",
  '  4. Finish       bord tasks complete <taskId> "proof: commit abc123, tests pass"',
  '     or ask      bord tasks block <taskId> "Which repo should this land in?"',
  "                  then wait: a reply in the issue's thread unblocks the task.",
  "",
  `  A claim is a lease (${DEFAULT_LEASE_SECONDS / 60} minutes by default): call tasks renew before it expires.`,
  "  The claim token is saved locally, so complete/fail/block/renew/release reuse it.",
  "  Agents cannot move an issue to done or canceled; a person does that.",
]

export function renderRootHelp(commands: Command[]): string {
  const rows = commands
    .filter((command) => command.run)
    .map((command) => [command.path.join(" "), command.summary])

  return [
    "bord — issues and tasks for people and their AI agents",
    "",
    "Usage:",
    "  bord <command> [arguments] [options]",
    "  bord <command> --help",
    "",
    "Commands:",
    indent(table(["COMMAND", "WHAT IT DOES"], rows), "  "),
    "",
    "Global options:",
    indent(table(["OPTION", "MEANING"], GLOBAL_OPTIONS), "  "),
    "",
    ...AUTH,
    "",
    ...WORKFLOW,
    "",
    "More detail: bord <command> --help",
  ].join("\n")
}

export function renderCommandHelp(
  command: Command,
  commands: Command[]
): string {
  const lines = ["Usage:", `  ${usage(command)}`, "", command.summary]

  if (command.details && command.details.length > 0) {
    for (const paragraph of command.details) {
      lines.push("", paragraph)
    }
  }

  if (!command.run) {
    const children = commands.filter(
      (candidate) =>
        candidate.path.length === command.path.length + 1 &&
        command.path.every((word, index) => candidate.path[index] === word)
    )
    lines.push(
      "",
      "Subcommands:",
      indent(
        table(
          ["COMMAND", "WHAT IT DOES"],
          children.map((child) => [
            child.path.slice(command.path.length).join(" "),
            child.summary,
          ])
        ),
        "  "
      )
    )
    lines.push("", "Run 'bord <command> --help' for a subcommand's arguments.")
    return lines.join("\n")
  }

  if (command.positionals && command.positionals.length > 0) {
    lines.push(
      "",
      "Arguments:",
      indent(
        table(
          ["ARGUMENT", "MEANING"],
          command.positionals.map((spec) => [
            positionalLabel(spec),
            spec.description,
          ])
        ),
        "  "
      )
    )
  }

  if (command.options && command.options.length > 0) {
    lines.push(
      "",
      "Options:",
      indent(
        table(
          ["OPTION", "MEANING"],
          command.options.map((spec) => [optionLabel(spec), spec.description])
        ),
        "  "
      )
    )
  }

  lines.push(
    "",
    "Global options (anywhere):",
    indent(table(["OPTION", "MEANING"], GLOBAL_OPTIONS), "  ")
  )

  if (command.examples && command.examples.length > 0) {
    lines.push(
      "",
      "Examples:",
      ...command.examples.map((example) => `  $ ${example}`)
    )
  }

  return lines.join("\n")
}

function usage(command: Command): string {
  if (!command.run) {
    return ["bord", ...command.path, "<subcommand>", "[options]"].join(" ")
  }
  const parts = ["bord", ...command.path]
  for (const spec of command.positionals ?? []) {
    const name = spec.variadic ? `${spec.name}...` : spec.name
    parts.push(spec.required ? `<${name}>` : `[${name}]`)
  }
  if ((command.options ?? []).length > 0) parts.push("[options]")
  return parts.join(" ")
}

function positionalLabel(spec: {
  name: string
  required?: boolean
  variadic?: boolean
}): string {
  const name = spec.variadic ? `${spec.name}...` : spec.name
  return spec.required ? `<${name}>` : `[${name}]`
}

function optionLabel(spec: OptionSpec): string {
  const base =
    spec.type === "boolean"
      ? spec.name
      : `${spec.name} <${spec.valueName ?? "value"}>`
  return spec.short ? `-${spec.short}, ${base}` : base
}

function indent(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((line) => (line === "" ? "" : `${prefix}${line}`))
    .join("\n")
}

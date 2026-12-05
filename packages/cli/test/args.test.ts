import { describe, expect, it } from "vitest"
import {
  argCsv,
  argInteger,
  parseCommandArgs,
  resolveCommand,
  splitGlobals,
} from "../src/args.ts"
import type { Command } from "../src/args.ts"
import { commands } from "../src/commands/index.ts"
import { UsageError } from "../src/errors.ts"

function command(path: string): Command {
  const found = commands.find((entry) => entry.path.join(" ") === path)
  if (!found) throw new Error(`no command ${path}`)
  return found
}

describe("splitGlobals", () => {
  it("extracts global flags from any position", () => {
    const { globals, tokens } = splitGlobals([
      "--url",
      "http://x.test",
      "issues",
      "list",
      "--json",
      "--as-user",
      "bob",
    ])
    expect(globals).toEqual({
      url: "http://x.test",
      asUser: "bob",
      json: true,
      help: false,
      version: false,
    })
    expect(tokens).toEqual(["issues", "list"])
  })

  it("accepts --flag=value and -h/-V", () => {
    const { globals, tokens } = splitGlobals([
      "-h",
      "--url=http://y.test",
      "--as-user=alice",
      "-V",
    ])
    expect(globals.url).toBe("http://y.test")
    expect(globals.asUser).toBe("alice")
    expect(globals.help).toBe(true)
    expect(globals.version).toBe(true)
    expect(tokens).toEqual([])
  })

  it("stops at -- so flagged text stays positional", () => {
    const { globals, tokens } = splitGlobals([
      "issues",
      "comment",
      "API-1",
      "--",
      "--not-a-flag",
    ])
    expect(globals.json).toBe(false)
    expect(tokens).toEqual(["issues", "comment", "API-1", "--", "--not-a-flag"])
  })

  it("rejects a missing value", () => {
    expect(() => splitGlobals(["--url"])).toThrow(UsageError)
  })
})

describe("resolveCommand", () => {
  it("takes the longest path and leaves arguments", () => {
    const { command: found, rest } = resolveCommand(
      ["issues", "show", "API-12"],
      commands
    )
    expect(found.path).toEqual(["issues", "show"])
    expect(rest).toEqual(["API-12"])
  })

  it("resolves group nodes", () => {
    const { command: found, rest } = resolveCommand(["issues"], commands)
    expect(found.path).toEqual(["issues"])
    expect(found.run).toBeUndefined()
    expect(rest).toEqual([])
  })

  it("rejects unknown commands and subcommands", () => {
    expect(() => resolveCommand(["nope"], commands)).toThrow(
      /unknown command "nope"/
    )
    expect(() => resolveCommand(["issues", "nope"], commands)).toThrow(
      /unknown subcommand "nope"/
    )
  })
})

describe("parseCommandArgs", () => {
  const list = command("issues list")

  it("parses repeatable, comma-separated and boolean options", () => {
    const args = parseCommandArgs(list, [
      "--state",
      "todo,in_progress",
      "--label",
      "a=b",
      "--label",
      "c=d",
      "--needs-input",
    ])
    expect(argCsv(args, "state")).toEqual(["todo", "in_progress"])
    expect(args.values["label"]).toEqual(["a=b", "c=d"])
    expect(args.values["needs-input"]).toBe(true)
  })

  it("validates required positionals", () => {
    expect(() => parseCommandArgs(command("issues show"), [])).toThrow(
      /missing argument <issue>/
    )
  })

  it("rejects extra positionals unless variadic", () => {
    expect(() =>
      parseCommandArgs(command("issues show"), ["API-1", "extra"])
    ).toThrow(/unexpected argument "extra"/)

    const comment = parseCommandArgs(command("issues comment"), [
      "API-1",
      "hello",
      "world",
    ])
    expect(comment.positionals).toEqual(["API-1", "hello", "world"])
  })

  it("rejects unknown options", () => {
    expect(() => parseCommandArgs(list, ["--nope"])).toThrow(/Unknown option/)
  })

  it("validates integer options", () => {
    const args = parseCommandArgs(list, ["--limit", "abc"])
    expect(() => argInteger(args, "limit", "--limit")).toThrow(
      /must be a whole number/
    )
  })
})

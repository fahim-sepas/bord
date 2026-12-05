// Helpers shared by command handlers.
import type { HandlerArgs } from "../args.ts"
import { argString } from "../args.ts"
import type { Context } from "../context.ts"
import { UsageError } from "../errors.ts"
import type { BordApiError } from "@bord/sdk"

export function requiredOption(
  args: HandlerArgs,
  key: string,
  optionName: string
): string {
  const value = argString(args, key)
  if (value === undefined || value.trim() === "") {
    throw new UsageError(`missing ${optionName}`)
  }
  return value
}

/**
 * Text from a flag or positional, or stdin when it is `-`.
 * Trailing newlines are dropped so a heredoc/pipe doesn't add blank lines.
 */
export async function textOrStdin(
  ctx: Context,
  value: string | undefined
): Promise<string | undefined> {
  if (value === undefined) return undefined
  if (value !== "-") return value
  return (await ctx.input()).replace(/\n+$/, "")
}

/** Board claim failures are races: another agent got there first. */
export function isClaimRace(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const candidate = error as Partial<BordApiError>
  return candidate.code === "conflict" || candidate.code === "board_error"
}

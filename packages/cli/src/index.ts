// Public surface for tests and embedding (the `bord` bin is ./bin.ts).
export { runCli, VERSION } from "./main.ts"
export type { CliIO } from "./main.ts"
export { commands } from "./commands/index.ts"
export type {
  Command,
  HandlerArgs,
  OptionSpec,
  PositionalSpec,
} from "./args.ts"
export {
  formatInbox,
  formatIssueDetail,
  formatIssueTable,
  formatMe,
  formatProjects,
  formatTask,
  formatTaskTable,
  formatTimeline,
  formatTimestamp,
  table,
} from "./output.ts"
export type { IssueSections, NameLookup } from "./output.ts"
export { createClaimStore, defaultClaimsFile } from "./claims.ts"
export type { ClaimStore, StoredClaim } from "./claims.ts"

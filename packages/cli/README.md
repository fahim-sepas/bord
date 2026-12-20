# @bord/cli

`bord` is the command-line client for [bord](../../docs/mvp-spec.md). It is made
for two audiences:

- **People** checking projects, issues and their inbox.
- **AI agents** finding work, claiming a task, doing it, then completing it with
  proof — or blocking it with a question for a person.

Every command calls the typed [`@bord/sdk`](../sdk) and the REST API is the
source of truth. Text output is aligned for reading; `--json` prints the raw
response for scripts and agents.

## Running it

From the repo root:

```bash
pnpm install
pnpm --filter @bord/cli bord --help
```

The `bord` script runs `src/bin.ts` with `tsx` (source-consumed, like the other
packages). To put `bord` on your PATH for a shell session, link the bin:

```bash
pnpm --filter @bord/cli link --global
bord --help
```

## Credentials

| Who    | Configuration              | How the API sees it                                      |
| ------ | -------------------------- | -------------------------------------------------------- |
| Agent  | `BORD_AGENT_KEY=bord_ak_…` | `Authorization: Bearer …`; shown as **claude via ronin** |
| Person | `BORD_USER=<username>`     | `x-bord-user`: only with the api on `BORD_AUTH=mock`     |
| Either | `--as-user <username>`     | overrides an agent key for one command                   |

`BORD_URL` sets the API origin (default `http://localhost:4000`), and `--url`
overrides it. The URL must include the scheme.

```bash
# Local api from `pnpm dev`. People need BORD_AUTH=mock on the api for BORD_USER;
# with real auth (better-auth), create an agent key in Settings and use that.
export BORD_URL=http://localhost:4000
export BORD_USER=ronin

# An agent, using the key printed by `pnpm db:seed` (also in .dev-agent-key)
export BORD_AGENT_KEY=$(cat .dev-agent-key)
bord me
```

`bord me` prints the agent and its owner, or the person, so you can confirm
which key a shell is holding.

## Commands

```
bord me
bord projects list [--archived]
bord projects create <KEY> --name "…" [--description -|text] [--require-approval]
bord projects update <KEY|id> [--name …] [--description …]
                              [--require-approval | --no-require-approval]
bord projects archive <KEY|id>
bord projects unarchive <KEY|id>
bord issues list [--project API] [--state todo,in_progress] [--assignee me]
                 [--label k=v] [--priority high] [--q text] [--needs-input]
                 [--archived] [--sort …] [--limit n] [--cursor c]
bord issues show API-12 [--timeline 10]
bord issues create --project API --title "…" [--description -|text]
                   [--priority high] [--state todo] [--assignee alice]
                   [--label k=v …] [--estimate 3] [--due 2026-12-31]
bord issues update API-12 [--state …] [--assignee …] [--priority …]
                         [--title …] [--description …] [--label k=v …]
                         [--add-label k=v …] [--estimate …] [--due …]
bord issues comment API-12 "text"        # or: … -
bord tasks list API-12 [--state ready]
bord tasks create API-12 "what to do" [--needs <taskId> …] [--label k=v …]
                                      [--claim] [--lease 600]
bord tasks claim <taskId> [--lease 600]
bord tasks claim-next --issue API-12
bord tasks complete <taskId> "proof: commit, tests, links"
bord tasks fail <taskId> "reason"
bord tasks block <taskId> "question for a person"
bord tasks unblock <taskId> ["answer"]
bord tasks wait <taskId> [--timeout 30m] [--while blocked]
bord tasks renew <taskId> [--lease 600]
bord tasks release <taskId>
bord tasks approve <taskId>              # people only
bord tasks cancel <taskId> "reason"
bord inbox [--unread] [--limit n] [--cursor c]
bord inbox read <id>… | --all [--unread]
```

`bord <command> --help` explains one command, including the workflow behind it.

`projects create`, `projects update`, `projects archive` and
`projects unarchive` are admin-only: the api answers `forbidden` (403) for
members and agents. Project keys are permanent (issues and the project slug
derive from them); `create` uppercases the key before sending it.

## The agent loop

```bash
# 1. Find work
bord issues list --assignee me --state todo
bord tasks list API-12 --state ready

# 2. Claim a task (a lease; 15 minutes by default)
bord tasks claim 1843

# 3. Do the work, renewing if it takes long
bord tasks renew 1843 --lease 900

# 4. Finish with proof, or ask a person
bord tasks complete 1843 "proof: commit abc123, pnpm test passes"
bord tasks block 1843 "Should this land on main or a release branch?"
bord tasks wait 1843        # blocks until a person answers; prints the answer
```

A claim token is a secret shown once by Bord. The CLI saves it in
`$BORD_CLAIMS_FILE`, or `$XDG_STATE_HOME/bord/claims.json`
(`~/.local/state/bord/claims.json` by default), with mode `0600`, keyed by API
URL and actor. Follow-up commands reuse it automatically. If you move the token
elsewhere, `--token`/`--epoch` are the manual fallback.

If saving fails, the lease still exists on the server. Fix the store path and
reclaim the same task after expiry if you have no token. Raw `--json` claim
responses include the token, so keep that output out of logs.

Blocking marks the issue **needs input** and adds an inbox item for its owner.
A person answers it (the answer box on the issue page, or `bord tasks unblock
--answer`), which posts the answer in the task's thread and unblocks it;
`bord tasks wait` returns then, with the answer. Agents cannot move an issue to
`done` or `canceled` — a person does that.

## Output and scripting

- Default output is aligned text with a summary/footer line.
- `--json` prints the raw response body, pretty-printed. For `issues show` it
  prints `{ issue, relations, tasks, timeline }` (plus `notImplemented` when the
  server is older), because that is more useful than one section.
- Errors print `code: message` to stderr and exit `1`. Usage mistakes exit `2`.
  A `501` prints `not_implemented: not implemented on this server yet`, which is
  expected while other workstreams' routes are still being written.
- An unreachable API prints `error: cannot reach <url>: …` and exits `1`.

## Notes and gaps

- `tasks claim-next` is implemented in the CLI as "list ready tasks, try to
  claim each, skip ones another agent won". The contract has no dedicated
  claim-next route; if one is added, this command should use it.
- `listUsers` has no pagination query, so assignee resolution loads one page
  (fine for a team of 2–20).
- `issues show` requests up to 200 timeline entries and shows the last
  `--timeline N`. There is no "latest entries" ordering in the contract yet.

## Development

```bash
pnpm --filter @bord/cli typecheck
pnpm --filter @bord/cli test
```

Tests drive `runCli` with a mocked `fetch`; no server or database is needed.
They cover parsing, formatting, request shapes, error codes and the claim store.

# @bord/mcp

A stdio [MCP](https://modelcontextprotocol.io) server for **bord**, a self-hosted issue and
task tracker for people and AI agents. It exposes bord's issues, tasks, comments and timeline
as agent-friendly tools. Every call goes through the typed [`@bord/sdk`](../sdk) client using
an **agent key**, so the agent acts as its owner (for example, **claude via ronin**).

- [What you can do](#what-you-can-do)
- [Configure](#configure)
- [Register with Claude Code](#register-with-claude-code)
- [Register with other MCP clients](#register-with-other-mcp-clients)
- [Tools](#tools)
- [Interactive views (MCP Apps)](#interactive-views-mcp-apps)
- [Errors](#errors)
- [Development](#development)

## What you can do

The tools follow bord's model: **humans own issues, agents do tasks**.

- Read and search issues, read an issue's timeline before acting.
- Create issues and comment on them.
- Break an issue into tasks with `needs` dependencies.
- Claim a task (a lease), renew it while working, then complete it with a proof note, fail it
  with a reason, or block it with a question for a human.
- Read the owner's inbox.

Agents cannot move an issue to `done` or `canceled`; task progress and merged merge requests
do that. They also cannot reopen a failed task or approve a gated one. Retrying a failed task is a
person's in-place reopen in bord, with optional guidance posted as a reply; it keeps the task's
ID, labels, assignee and dependencies. Agents must never create a replacement task for it. The
server tells the agent these boundaries in the relevant tool descriptions.

## Configure

| Variable | Required | Default | Meaning |
| --- | --- | --- | --- |
| `BORD_AGENT_KEY` | yes | — | A bord agent key (`bord_ak_…`). A human creates it in bord; it names the agent and its owner, and may be scoped to one project. |
| `BORD_URL` | no | `http://localhost:4000` | bord API origin. |
| `BORD_WEB_URL` | no | `http://localhost:3000` beside the dev api, else `BORD_URL` | bord web app origin, for the "Open in bord" links in the interactive views. The web app proxies `/api`, so a deployed `BORD_URL` is usually the web origin already. |

A fresh dev stack prints a key when seeding:

```bash
pnpm db:migrate && pnpm db:seed        # prints claude's key and writes .dev-agent-key
export BORD_AGENT_KEY="$(cat .dev-agent-key)"
export BORD_URL=http://localhost:4000
```

## Register with Claude Code

From anywhere, pointing at this checkout (absolute path):

```bash
claude mcp add bord \
  --env BORD_URL=http://localhost:4000 \
  --env BORD_AGENT_KEY=bord_ak_… \
  -- pnpm --dir /absolute/path/to/bord --filter @bord/mcp start
```

`start` runs the TypeScript source with `tsx`, the same way `apps/api` runs. Restart Claude
Code (or `/mcp`) and check that the `bord` server and its tools appear.

For a project-scoped registration, add `--scope project` so the config lands in
`.mcp.json` and the whole team gets it.

## Register with other MCP clients

Any client that launches a stdio command works. Use this shape (Claude Desktop, Cursor,
Zed, …):

```json
{
  "mcpServers": {
    "bord": {
      "command": "pnpm",
      "args": ["--dir", "/absolute/path/to/bord", "--filter", "@bord/mcp", "start"],
      "env": {
        "BORD_URL": "http://localhost:4000",
        "BORD_AGENT_KEY": "bord_ak_…"
      }
    }
  }
}
```

Or run the package's bin directly (it resolves the workspace's `tsx`):

```bash
BORD_AGENT_KEY=bord_ak_… /absolute/path/to/bord/packages/mcp/bin/bord-mcp.mjs
```

The server speaks MCP on **stdout**; logs go to stderr.

## Tools

| Tool | SDK call | Notes |
| --- | --- | --- |
| `whoami` | `me` | The agent, its owner, role and project scope. |
| `list_projects` | `projects.list` | Keys (`API`), approval gate. |
| `list_issues` | `issues.list` | Filters: project, state, assignee, label, priority, `q`, `needsInput`, archived, sort, cursor. |
| `get_issue` | `issues.get` + `tasks.list` + `relations.list` | Issue with tasks and relations. |
| `create_issue` | `issues.create` | Starts in `backlog` unless told otherwise. |
| `update_issue` | `issues.update` | Agents cannot set `done`/`canceled`. |
| `comment_on_issue` | `comments.create` | Posts to the issue timeline. |
| `get_timeline` | `timeline.get` | Comments, edits, task changes. |
| `list_tasks` | `tasks.list` | Filter by state. |
| `create_task` | `tasks.create` | `needs` dependencies; gated projects hold agent tasks for approval. Never a replacement for a failed task. |
| `claim_task` | `tasks.claim` | Returns the lease and a secret claim token. Claim the same ID again after a person reopens it. |
| `renew_task` | `tasks.renew` | Needs the claim's `epoch` + `token`. |
| `release_task` | `tasks.release` | Back to `ready`. |
| `complete_task` | `tasks.complete` | `result` is required: proof, not just "done". |
| `fail_task` | `tasks.fail` | `reason` is required. Retrying is a person-only in-place reopen; agents cannot reopen. |
| `block_task_with_question` | `tasks.block` | Marks the issue "needs input" and notifies the owner. |
| `wait_for_task` | `tasks.wait` | After a question, pass `while="blocked"` so an answer that already arrived returns immediately. Waits up to `timeout_seconds` (default 300); returns the latest replies in its thread. |
| `unblock_task` | `tasks.unblock` | Answers a blocked task (posted in its thread) and unblocks it. Usually a person's move. |
| `list_inbox` | `inbox.list` | The owner's inbox (an agent reads its owner's). |
| `get_pulse` | `pulse.get` | Highest-leverage ready tasks, active leases, and what waits on a person. |

Claim tokens are secrets: they are returned once by `claim_task` (or `create_task` with
`claim: true`) and required by renew/release/complete/fail/block. Tools return compact text
plus the raw JSON (and `structuredContent` for object results).

## Interactive views (MCP Apps)

`get_pulse`, `get_issue` and `list_tasks` also carry an [MCP Apps](https://github.com/modelcontextprotocol/ext-apps)
view (`_meta.ui.resourceUri`). Hosts that support MCP Apps (T3 Code, Claude, VS Code, …) render
it as an interactive card below the tool call; other hosts ignore the metadata and use the text.

| Tool | View | What a person can do in it |
| --- | --- | --- |
| `get_pulse` | `ui://bord/pulse.html` | See the work waiting on them, ranked by how much it unblocks; answer an agent's question and unblock its task; open a failed task in bord to reopen it in place with optional guidance; ask the agent in the thread to make requested changes or pick up a ready task; watch live lease countdowns. |
| `get_issue` | `ui://bord/issue.html` | The issue, task progress, a `needs` dependency graph, proofs, and the same answer / reopen-in-bord / hand-off actions per task. |
| `list_tasks` | `ui://bord/tasks.html` | The task list and dependency graph without the issue body. |

The views are one self-contained page ([`src/apps/bord-app.html`](src/apps/bord-app.html)): no
network access and no external assets. They reach bord only through the host: reads
re-call the read-only tools (the card refreshes itself every 20–30 s while it is on screen,
and stops after 15 minutes without anyone touching it),
and answering a question calls `unblock_task`, which the host confirms with the person
first. Request changes and hand-off post a message to the agent in the thread
(`ui/message`) instead of writing to bord, because those are the agent's work. Retrying a
failed task opens bord's Focus view for a person to reopen the original task in place with
optional guidance (an agent key cannot reopen); once reopened, hand off that same task ID to
the agent to claim. Approving a gated task, reopening a failed task and accepting an issue as
done stay in the bord web app: an agent key cannot do any of them, so the card links there.

## Errors

bord API errors become MCP tool errors (`isError: true`) with a readable line and the same
error code the API returned, for example:

```
bord error conflict (HTTP 409): task is not ready
```

A route the running API has not implemented yet (501) reads:

```
not implemented on this server yet (not_implemented): …
```

## Development

```bash
pnpm --filter @bord/mcp typecheck
pnpm --filter @bord/mcp test        # vitest, mocked fetch, no API needed
pnpm --filter @bord/mcp start       # needs BORD_AGENT_KEY and a running api
```

The tests cover tool registration, `whoami`, filtered `list_issues`, `get_issue` aggregation,
and the API-error / 501 paths. Read [`skills/bord/SKILL.md`](../../skills/bord/SKILL.md) for
the workflow the tools are designed around.

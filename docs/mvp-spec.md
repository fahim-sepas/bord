# bord MVP spec

A self-hosted issue and task tracker for a small team (2–20 people) and their AI agents,
built on [`@vercel/board`](https://github.com/vercel/board) (Apache-2.0). It must be easy to
understand and operate for both people and agents.

Settled in a design review on 2026-12-05. Anything not listed here is out of MVP scope.

## Architecture

| Piece | Decision |
| --- | --- |
| Board | `@vercel/board` from npm as a library, mounted with the `postgres()` backend. No Vercel dependency. |
| Repo | Monorepo. |
| `web` | This Next.js 16 + shadcn + ui-sdk app. UI only. |
| `api` | TypeScript service (e.g. Hono). Owns the REST API (the single source of truth), issue tables, agent-key exchange, and mounts `board()`. |
| `worker` | Board watchers, derived issue state, webhook delivery, GitLab/Mattermost processing, timer reconciliation on startup. |
| Shared packages | DB schema (Drizzle), typed SDK, CLI, MCP server. |
| Storage | Postgres (our tables + board's schema). MinIO for attachments via an S3 `BlobStore` we write for board. |
| Deploy | Docker Compose: Postgres, MinIO, web, api, worker. Published images; `docker compose up` gives a working stack. |
| Backups | Documented `pg_dump` + MinIO bucket replication. |

## Identity and access

- **People** sign in with **better-auth** (username + password, sessions in Postgres) today.
  In-house **LDAP** comes next as a better-auth plugin (LDAP bind → same `users` row and
  session), replacing the Dex plan; see docs/architecture.md, "Identity and auth".
- **Roles**: **admin** (projects, members, any agent key, webhooks, hard delete) and **member**
  (everything else). Stored on the user today (the first account is admin); once LDAP lands they
  come from two LDAP groups, and users in neither group cannot log in.
- **Agents** use **agent keys**: a human creates a named key (e.g. `claude`) in the UI, scoped
  per project, revocable. The `api` acts as an OIDC issuer and exchanges the key for a
  short-lived JWT. The agent appears as **claude via ronin**.
- Board trusts only our `api`, which resolves people (sessions) and agents (keys) itself. GitLab CI jobs may also post
  with GitLab's own OIDC tokens.
- **Agent default permissions:** claim / complete / fail tasks, create tasks, create and comment
  on issues. Agents **cannot** move issues to `done` or `canceled`. Admins can widen or narrow
  this per key.

## Domain model

### Issue (our Postgres tables)

- Fields: title, description (markdown), state, project, labels (`key=value`), assignee
  (always one accountable **human**), priority (`urgent|high|medium|low|none`), due date,
  estimate (points `1|2|3|5|8`), relations (`blocks`, `blocked-by`, `relates-to`,
  `duplicate-of`).
- Fixed states: `backlog → todo → in_progress → in_review → done`, plus `canceled`.
- Each issue has a board thread in its project's channel; that thread is the issue's timeline.
  Every issue edit is also posted there as an event, giving one audit trail.
- Deletion: members and agents archive (reversible). Only admins hard-delete.

### Task (board tasks)

- Board's task model as-is: states `waiting, ready, claimed, blocked, completed, failed,
  canceled`; claims are leases (board default 5 min, renewable); dependencies via `needs`.
- Lives in its issue's thread. Worked by agents or people.
- Completing a task requires a result note (proof: commit, test output, links).
- **Approval gate:** per-project toggle, default off. When on, agent-created tasks start in
  `waiting` until a human approves them.
- **Asking a human:** an agent blocks its task with a question. The issue shows a
  "needs input" badge, the issue owner gets an inbox item and a Mattermost ping, and a reply in
  the thread unblocks it. The agent waits with board's `wait`.

### Derived issue state

- First task claimed → `in_progress`.
- All tasks completed → `in_review`.
- GitLab MR opened that mentions the issue → `in_review`; MR merged → `done` (unless the MR
  says `refs` instead of `fixes`).
- Anyone allowed can override manually.

### Grouping

- **Projects** with short keys (issues read `API-123`), each mapped to a board channel
  (e.g. `projects/API`).
- Everything else is `key=value` labels (`type=bug`, `area=auth`).

## Interfaces

- **HTTP API** — source of truth; every client is a thin layer over it.
- **Web UI** — home is a filterable list with saved views; per-project Kanban toggle; issue page
  as a thread timeline (description, comments, state changes, task progress, agent updates);
  inbox (assignments, mentions, watched-issue changes, agent questions); an activity feed of
  what people and agents do across projects, live; live updates via board's SSE feed. Search
  uses Postgres full-text.
- **CLI** — issue commands (e.g. `bord issue create`), alongside board's `vb tasks` for tasks.
- **MCP server + SKILL.md** — issue and task tools, plus a skill teaching agents the workflow
  and state machine.
- **Outgoing webhooks** — HMAC-signed, retried with backoff.

## Integrations

- **GitLab (self-hosted)** — our own webhook receiver for MR and push events. Mentions of
  `API-123` in branches, commits, and MRs link to the issue and drive the state rules above.
- **Mattermost** — one-way: issue and task events posted to a mapped channel per project, plus a
  `/bord` slash command to create or look up issues. No thread mirroring in MVP.
- **No import** from other trackers in MVP.

## Known risks

- Board's core engine `experimental-a2` ships only as a bundled npm package (MIT); its source
  repo wasn't reachable. We depend on it as-is.
- `postgres()` timers run in-process and may be lost on restart; the worker reconciles them on
  startup.
- Built by us: the GitLab receiver, the Mattermost bridge, and the MinIO `BlobStore`.

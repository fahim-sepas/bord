# bord MVP spec

A self-hosted issue and task tracker for a small team (2–20 people) and their AI agents,
built on PostgreSQL. It must be easy to
understand and operate for both people and agents.

Settled in a design review on 2026-12-05. Anything not listed here is out of MVP scope.

## Architecture

| Piece | Decision |
| --- | --- |
| Repo | Monorepo. |
| `web` | This Next.js 16 + shadcn + ui-sdk app. UI only. |
| `api` | Hono REST API, authentication, issue and task operations and event stream. |
| `worker` | Inbox processing, webhook delivery and lease expiry. |
| Shared packages | DB schema (Drizzle), typed SDK, CLI, MCP server. |
| Storage | PostgreSQL for collaboration data and MinIO for existing file bytes. |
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
  per project, revocable. The API validates the key and attributes actions to the agent
  and owner, for example **claude via ronin**.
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
- Each issue has a timeline of comments, edits and task transitions.
- People may archive issues reversibly. Only admins may hard-delete them.

### Tasks

- The seven states are `waiting`, `ready`, `claimed`, `blocked`, `completed`, `failed` and
  `canceled`. Claims are renewable leases of 15 minutes by default. Dependencies use `needs`.
- Tasks belong to an issue and keep their own replies. People can retry a failed task in place.
- Completing a task requires a result note (proof: commit, test output, links).
- **Approval gate:** per-project toggle, default off. When on, agent-created tasks start in
  `blocked` until a person approves them. Unmet dependencies keep the approved task waiting.
- **Asking a human:** an agent blocks its task with a question. The issue shows a
  "needs input" badge. The issue owner gets an inbox item. Answering and unblocking
  happen in one transaction. An agent can wait with `bord tasks wait`.

### Derived issue state

- First task claimed → `in_progress`.
- All tasks completed → `in_review`.
- GitLab MR opened that mentions the issue → `in_review`; MR merged → `done` (unless the MR
  says `refs` instead of `fixes`).
- Anyone allowed can override manually.

### Grouping

- **Projects** have short keys. An issue key combines the project and number, for example `API-123`.
- Everything else is `key=value` labels (`type=bug`, `area=auth`).

## Interfaces

- **HTTP API** — source of truth; every client is a thin layer over it.
- **Web UI** — home is a filterable list with saved views; per-project Kanban toggle; issue page
  as a thread timeline (description, comments, state changes, task progress, agent updates);
  inbox (assignments, mentions, watched-issue changes, agent questions); an activity feed of
  what people and agents do across projects, live via `/api/v1/events`. Search
  uses Postgres full-text.
- **CLI** — `bord issues` and `bord tasks` use the same API as the web app.
- **MCP server + SKILL.md** — issue and task tools, plus a skill teaching agents the workflow
  and state machine.
- **Outgoing webhooks** — HMAC-signed, retried with backoff.

## Integrations

- **GitLab (self-hosted)** — our own webhook receiver for MR and push events. Mentions of
  `API-123` in branches, commits, and MRs link to the issue and drive the state rules above.
- **Mattermost** — one-way: issue and task events posted to a mapped channel per project, plus a
  `/bord` slash command to create or look up issues. No thread mirroring in MVP.
- **No import** from other trackers in MVP.

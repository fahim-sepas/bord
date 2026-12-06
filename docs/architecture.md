# bord architecture

How the foundation is put together, and the contract the parallel workstreams build on.
Read [mvp-spec.md](./mvp-spec.md) first for the product.

## Layout

```
apps/
  web/        Next.js 16 + shadcn + ui-sdk. UI only. /api/* is proxied to the api (next.config.ts).
  api/        Hono on @hono/node-server, :4000. Our REST API (/api/v1), board mounted at /api/board.
  worker/     Skeleton. Later: board watchers, derived state, webhooks, GitLab/Mattermost, timer reconcile.
packages/
  contracts/  zod schemas + inferred types + the route table. THE source of truth for API shapes.
  db/         Drizzle schema + migrations for our tables (Postgres schema "bord"), postgres.js driver.
  sdk/        Typed fetch client: one method per contract route. Browser, CLI and MCP use it.
docs/         Spec and this file.
infra/        Dev infra bits (Postgres init SQL).
docker-compose.yml   Postgres 17 (host :5434, plus bord_test) and MinIO (+ bucket bord-board).
```

Every package is ESM TypeScript consumed as source (`exports` point at `src/*.ts`; relative
imports carry `.ts`). The api and worker run with `tsx`; Next compiles workspace packages itself
(`transpilePackages`). `tsconfig.base.json` sets `erasableSyntaxOnly`, so the same files also
run under Node's native type stripping (no enums, no parameter properties, no namespaces).

## Running it

```bash
pnpm install
cp .env.example .env
docker compose up -d
pnpm db:migrate        # bord schema (drizzle), then board's schema.sql
pnpm db:seed           # users ronin/alice/bob (password bord-dev-password), claude's agent key (.dev-agent-key), API + WEB issues
pnpm dev               # api :4000 + web :3000

# web: http://localhost:3000/login as ronin / bord-dev-password
curl -H "Authorization: Bearer $(cat .dev-agent-key)" localhost:4000/api/v1/me
pnpm typecheck && pnpm lint && pnpm test   # api tests need docker compose (bord_test database)
```

## The contract (`@bord/contracts`)

- `src/*.ts` hold the domain schemas (Project, Issue, IssueRelation, Comment, TimelineEntry,
  Task, SavedView, InboxItem, AgentKey, Webhook, BordEvent) and the actor model (`ActorRef`).
- `src/routes.ts` is the route table: `routes.<name> = { method, path, access, summary,
  params?, query?, body?, response, status?, stream? }`. Route **names** are stable identifiers:
  SDK methods, CLI commands and MCP tools key off them.
- Helper types: `RouteParams/Query/Body/Response<N>` (what clients send/receive) and
  `ParsedParams/Query/Body<N>` (what handlers get after parsing).
- Conventions: REST under `/api/v1`; lists answer `{ items, nextCursor }` with opaque cursors;
  errors are `{ error: { code, message, details? } }` with `ErrorCode`; query lists accept
  `?state=a,b` and repeated params; ids are UUIDv7; timestamps ISO strings; board message ids
  are opaque strings.
- `access`: `public` | `any` (person or agent) | `person` | `admin`. The router enforces it;
  handlers enforce finer rules (agents can't set `done`/`canceled`, project-scoped keys, owners).

**How the api binds it** (`apps/api/src/http/router.ts`): `mountContract` walks the whole route
table and mounts every route. Each one checks access, parses params/query/body with the
contract's schemas (400 `bad_request` with zod issues on failure), then calls the handler if one
is registered, or answers **501 `not_implemented`**. Outside production, every JSON response is
validated against the contract's `response` schema (a mismatch is a 500), so a handler can't
drift from the contract silently. Handlers live in `apps/api/src/routes/<area>.ts` as
`export const xHandlers = { routeName: async ({ actor, params, query, body, deps, c }) => … }
satisfies Handlers` and are spread into `routes/index.ts`.

**How the SDK binds it** (`packages/sdk`): `createBordClient({ baseUrl, agentKey | userId, fetch })`
exposes one method per route (`issues.list`, `tasks.complete`, …). A `satisfies
Record<RouteName, true>` check makes typecheck fail when a route has no SDK method.

To change the API: edit `packages/contracts`, then the SDK method (typecheck tells you), then the
handler. Additive changes only once other workstreams depend on a shape.

## Identity and auth

`apps/api/src/auth/` resolves every request to an `Actor` behind one interface:

```ts
// apps/api/src/auth/types.ts
type Actor =
  | { kind: "user"; user: UserRow }
  | { kind: "agent"; agentKeyId; agentName; owner: UserRow; projectScope: string | null }
interface AuthProvider {
  name: "better-auth" | "mock"; signUp: boolean
  authenticate(request: Request): Promise<Actor | null>
  handler?(request: Request): Promise<Response>   // serves /api/auth/*
}
```

`BORD_AUTH` picks the provider. Both resolve agents the same way first
(`auth/agent-keys.ts#authenticateAgentKey`): `Authorization: Bearer bord_ak_…` → an agent key row
(SHA-256 hashed, not revoked) → `{ kind: "agent", agentName, owner }`, shown as **claude via ronin**.

**`better-auth` (default)** — `auth/better-auth.ts`. People sign in with **username + password**
([better-auth](https://better-auth.com) 1.7, username plugin over email-and-password):

- Mounted at **`/api/auth/*`** in `app.ts` (sign-in/up/out, `get-session`, `list-sessions`,
  `revoke-session`, `change-password`, …). The web reaches it same-origin through the Next
  rewrite, so cookies are first-party; `BETTER_AUTH_URL` is the **web** origin.
- Drizzle adapter on our schema: better-auth's `user` **is** `bord.users` (`name` → `display_name`,
  `image` → `avatar_url`, `username` from the plugin, `role` an additional field with
  `input: false`), plus `bord.sessions`, `bord.accounts` (`provider_id = 'credential'` holds the
  scrypt hash) and `bord.verifications`. Ids are UUIDv7 like everything else.
- `authenticate` reads the `bord.session_token` cookie via `auth.api.getSession`
  (`disableRefresh`: read-only); the web's `authClient.useSession()` in the app shell hits
  `get-session`, which slides the 30-day expiry and refreshes the cookie.
- `x-bord-user` is rejected (401) so a dev habit can't fail open.
- The first person to sign up on an empty install becomes `admin`; later ones are `member`.
  Sign-up is open in dev and closed in production unless `BORD_AUTH_ALLOW_SIGNUP=true`.
  **`pnpm user <username> [--name … --email … --role admin]`** creates a person or resets a
  password (random, printed once, or `--password-stdin`) and signs them out everywhere; it's how
  the first admin gets in on a closed install. After that, admins manage people in the web
  (**Settings → People**) or over the API (see "People and roles" below).
  the first admin gets in on a closed install.
- Usernames follow the contract's `Username` (`^[a-z][a-z0-9_-]{0,31}$`, lowercased first) and
  are immutable; better-auth's `/update-user` is disabled (profile edits will be our own route).
- Hardening: better-auth's origin check on cookie requests to `/api/auth/*`; our
  `hooks.before` refusing cross-site `/sign-in/*` and `/sign-up/*` (login CSRF; the username
  endpoint isn't covered by better-auth's own Fetch-Metadata check); and in `app.ts` a CSRF guard
  for **every cookie-authenticated write** under `/api/` (`Sec-Fetch-Site` must be same-origin,
  `Origin` must be the app's: `BETTER_AUTH_URL` + `BETTER_AUTH_TRUSTED_ORIGINS`).
  `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL` are required in production.
- **Rate limits** (production: 3 sign-in attempts / 10 s per client IP) key off
  `BORD_CLIENT_IP_HEADER` (default `x-real-ip`). Next's rewrite forwards no client IP, so the
  reverse proxy in front of the web must set that header, overwriting any client value. Without
  one, every client shares one bucket; with a header clients can set, limits are bypassable.
- `pnpm db:seed` (dev only; refused in production) gives ronin/alice/bob the password
  `bord-dev-password` (`BORD_SEED_PASSWORD`).
- `GET /api/v1/auth/config` (public) tells the web which login page to render.

**`mock`** — `auth/mock.ts`, for tests and quick scripts; refused when `NODE_ENV=production`:
`x-bord-user: <user id or username>` → that person; cookie `bord_dev_user` set by
`POST /api/v1/dev/login` (the web shows the seeded-user picker). No passwords. API tests run
on mock (`startApi()`), except `test/better-auth.test.ts`.

No credentials → `null` → routes that aren't `public` answer 401. Bad credentials → 401.
A Hono middleware resolves the actor once per request for everything under `/api/` except
`/api/auth/*`.

**LDAP next.** Add a better-auth plugin in `auth/better-auth.ts` with a `/sign-in/ldap` endpoint
that binds as the user against the directory, maps groups to `admin`/`member`, upserts the
`users` row (`external_id` = DN or uid) and an `accounts` row with `provider_id = 'ldap'`, then
creates the session through `ctx.context.internalAdapter`. Sessions, the web's session handling
and `Actor` stay as they are; only the login form's submit call changes. Agent keys are untouched.

## People and roles (admin)

Roles are global (`users.role`: `admin` | `member`); there's no per-project membership. Admin
routes, all `access: "admin"` and served by `services/people.ts` (which `pnpm user` shares):

- **`createUser`** `POST /api/v1/users` `{ username, displayName, email, role }` → 201
  `{ user, password }`. The password is random, hashed with better-auth's `hashPassword`
  (`better-auth/crypto`) into the `credential` account row, and returned **once**.
- **`resetUserPassword`** `POST /api/v1/users/:user/reset-password` → `{ user, password }`: a
  new one-time password, and every session of theirs is deleted (signed out everywhere).
- **`updateUser`** `PATCH /api/v1/users/:user` `{ displayName?, email?, role?, deactivated? }`.
  Any change that would leave **no active admin** (demoting or deactivating the last one,
  yourself included) answers 409; the check locks the active admin rows in the transaction.
  Admins can't deactivate themselves (403).
- **Deactivation** sets `users.deactivated_at` (migration 0004) and deletes their sessions.
  While it's set: better-auth refuses to create a session (`databaseHooks.session.create`),
  `authenticate` ignores any session, mock auth and dev login refuse them, and
  `authenticateAgentKey` refuses their keys (401); an open `/api/v1/events` stream ends at its
  next heartbeat. Keys aren't revoked, so reactivating restores them. `User.deactivatedAt` is public: pickers leave deactivated people out, while
  existing assignees and authors still render.

An LDAP plugin later owns role and activation for directory users (groups → role; in neither
group → can't sign in); these routes stay for local accounts.

## How identity reaches board

Board must see the same identity, both for direct board HTTP calls (browser, scripts at
`/api/board/*`) and for board calls our own handlers make. One mechanism serves both
(`apps/api/src/board/identity.ts`):

1. Our `AuthProvider` resolves the request to an `Actor` (as above).
2. The request is rewritten into an **internal board request**: every `x-bord-*`,
   `x-board-profile`, `x-board-can`, `authorization` and `cookie` header the caller sent is
   stripped; then we set a per-process random secret (`x-bord-internal`) plus the person's id
   and username.
3. `board({ authenticate })` is our verifier: it trusts **only** that secret and returns the host
   principal `{ id: "bord:user:<userId>", kind: "person", handle: <username> }`. Anything else
   is `null`, so board answers 401.
4. For an **agent**, the principal is its owner and we force `x-board-profile: <agentName>`.
   Board's actor is then `bord:user:<ownerId>+claude`, rendered by board itself as
   `kind: "agent", name: "claude", handle: "ronin/claude", via: { name: "ronin" }` —
   i.e. **claude via ronin**, natively.
5. A **project-scoped** agent key also gets `x-board-can: projects/<key>=read,post,react,label`,
   so board itself refuses writes outside that project's channel (tested).

`@bord/contracts` has `boardActorId(userId, agentName?)` and `parseBoardActorId(id)` to map
between board actors and our users; `apps/api/src/services/actors.ts#resolveBoardActors` turns a
batch of board author ids into `ActorRef`s.

**Server-side calls** go through `BoardGateway` (`board/gateway.ts`): `deps.board.gateway.as(actor)
.post(...) / .reply(...) / .thread(...) / .tasks.claim(...)`. Each call is an HTTP request to
board's protocol dispatched in-process to `team.fetch` with the actor's internal headers — the
exact same authentication and authorization path as an external call. Do **not** use the board
handle's own methods (`team.post(...)`) for user actions: on a backend we keep, they act as
board's own code (`board:client`), not as the user. They're fine for system writes (the worker).

## Where things live

| Thing | Where | Notes |
| --- | --- | --- |
| Users, projects, issues, relations, agent keys, saved views, inbox, webhooks | our tables, schema `bord` | `packages/db/src/schema.ts` |
| Issue numbering | `projects.issue_seq`, bumped in the create transaction | `API-123` |
| Board order (Kanban) | `issues.rank`: a fractional index key per project, `COLLATE "C"` | new issues go on top; `POST /api/v1/issues/:issue/move {after?, before?, state?}` writes one row between its neighbours (stale or tied neighbours: right after `after`). A reorder alone isn't posted to the thread or `event_log` and keeps `updated_at`; a state change is an ordinary edit. `?sort=manual` lists in this order. The web remembers List/Board per project and browser (`localStorage` `bord.projectLayout.<project id>`) |
| Full-text search | `issues.search` generated tsvector (english, title A / description B) + GIN | `?q=` uses `websearch_to_tsquery` |
| Issue timeline + comments | board: the issue's thread in `projects/<key>` | root id in `issues.board_thread_id` |
| Tasks | board tasks, **not** our tables | see below |
| Events outbox | `bord.event_log` (bigserial cursor) | appended in the same tx as the change; SSE + webhooks read it |
| `/api/board` for people and `vb` | `board/label-guard.ts` | the mount passes reads and only the writes people and `vb` need (posts, edits, reactions, labels, attachments, schedules, task work), never one that carries, sets or unsets a `bord.*` label, nor `/tasks` with `re`; board middleware also drops any post with `bord.*` labels that bord's gateway or board's handle didn't write. Syncs, watchers, grants and imports aren't open |
| Activity feed (`/activity`, `GET /api/v1/activity`) | board's event feed over `projects/`, read as the caller | not `event_log`: it also sees writes made on board directly and task-thread replies. Newest 100 (board's `last`), then `?after=<cursor>`; the web wakes on board's SSE (`/api/board/events`). It can't page back |
| Board's own data | board's tables (`a2_*`, `board_*`) in schema `public` | migrated by `pnpm db:migrate` / `autoMigrate` |
| Attachments | MinIO bucket `bord-board` via our S3 `BlobStore` | `board/blob-s3.ts` |

**Issue create** (`services/issues.ts#createIssue`) runs in one DB transaction: bump the project's
sequence, insert the issue, post the thread root to the project's channel **as the caller**
(idempotency key `bord-issue-<issue id>`, labels `bord.kind=issue`, `bord.issue=<id>`,
`bord.key=API-12`), store the root id, append `issue.created`. If board refuses, the
transaction rolls back and no issue exists.

**Tasks.** A board task is a thread root of its own (board can't make a reply into a task), so an
issue's tasks are task threads in the project's channel labelled `bord.issue=<issue id>`.
"Tasks of issue X" is `GET /tasks?channel=projects/api&label=bord.issue=<id>` on board — no
index table needed. Task routes in our API proxy board's ops through the gateway as the caller
(so claims, leases and ownership are board's). Completion requires a result note (our contract
enforces `result` min length 1; board itself doesn't). **Approval gate:** board's `waiting`
state only means "a `needs` dependency isn't complete", so an agent-created task in a gated project
(`requireAgentTaskApproval`) is created then `block`ed with `kind: "approval"` (board lets the
owner hold an unclaimed task); `approveTask` (people only) unblocks it, `cancelTask` calls it off;
`Task.awaitingApproval` = `blocked?.kind === "approval"`. **`listApprovals`**
(`GET /api/v1/approvals[?project=]`, people only) reads each live project's channel once as the
caller and returns the held tasks with their issue (`PendingApproval`), oldest first; the web's
`/approvals` page and the sidebar count use it. `TaskCounts.awaitingApproval` badges issue rows.
Issues carry `taskCounts` (`total`, `completed`, `blocked`) for list rows and cards without a
task fetch: canceled tasks don't count toward `total`, effective states are used, and it is
`null` when board can't be read. `listIssues` reads each project channel once and groups by
`bord.issue`, never once per issue.

**Timeline.** Board thread events (messages, task changes) plus our issue edit events, which the
issue-update handler must also post into the thread (labelled `bord.event=issue.updated`), so the
thread is the one audit trail (`TimelineEntry` in contracts).

## Ownership map

Four workstreams run in parallel next. Each owns directories outright; shared files have rules.

| Workstream | Owns (create/edit freely) | Contract routes it implements |
| --- | --- | --- |
| **1. api: issues & timeline** | `apps/api/src/routes/{issues,relations,comments,timeline,views,events,projects}.ts`, `apps/api/src/services/{issues,relations,comments,timeline,views,events,projects}.ts`, their tests | `updateProject`, `updateIssue`, `archiveIssue`, `deleteIssue`, relations ×3, `listComments`, `createComment`, `getTimeline`, saved views ×5, `events` (SSE from `event_log`) |
| **2. api: tasks, inbox, keys, webhooks + worker** | `apps/api/src/routes/{tasks,inbox,agent-keys,webhooks}.ts`, matching `services/`, `apps/worker/**` | tasks ×12, `listInbox`, `markInboxRead`, agent keys ×3, webhooks ×5; worker: derived issue state, `needs_input`, inbox items, webhook delivery, timer reconcile |
| **3. web** | `apps/web/**` | none; consumes `@bord/sdk` (same origin, cookie auth; better-auth's `authClient` for sign-in) |
| **4. cli + mcp** | `packages/cli/**`, `packages/mcp/**`, `skills/bord/**` | none; consumes `@bord/sdk` with an agent key |

Shared files and their rules:

- **`packages/contracts/**`** — owned by the foundation. Additive changes only (new optional
  fields, new routes, new enum members at the end). Each workstream edits only the section of
  `routes.ts` for its routes. Renames/removals need a coordinated change.
- **`packages/sdk/src/index.ts`** — add a method when a route is added (typecheck forces it).
- **`apps/api/src/routes/index.ts`** — one spread line per handler file; trivial merges.
- **`packages/db/src/schema.ts` + `drizzle/`** — additive columns/tables. Drizzle's journal
  conflicts if two branches generate migrations: generate on a freshly rebased branch, never
  hand-merge `drizzle/meta`.
- **`apps/api/src/{app,http,auth,board,deps,config}.ts`** — foundation; change only with a reason
  noted in the PR (e.g. the gateway needs a new board call: add a method to `BoardActorClient`).
- Ids and labels: our board labels use the `bord.` prefix (`bord.issue`, `bord.kind`, `bord.key`,
  `bord.event`); board reserves `board.`.

## `@vercel/board` gotchas (0.64.0)

- **Identity.** `board({ authenticate })` replaces the default OIDC verifier entirely: Vercel and
  GitHub tokens are not accepted, so the stock `vb` CLI can't mint a token for this board. A host
  principal carries `{ id, kind, handle }` only; `kind: "person"` gets full access (incl.
  `manage`, so any person can cancel/unblock anyone's task). Board's `name` for a person equals
  their handle (username); it has no display name. Agents are profiles (`x-board-profile`); board
  lowercases/compares them case-insensitively; names are a letter + ≤31 letters/digits/hyphens.
- **Handle methods act as board's own code** on a backend we keep (`board:client`). Use the
  gateway for anything done on someone's behalf.
- **`url` must be set** (`BORD_BOARD_URL`): self-hosted without it, board infers it only in
  development and otherwise answers 500 `no_board_url`. Discovery (`GET /api/board`) reports
  `team_id`/`project_id` null — expected without Vercel.
- **Postgres backend uses `pg`**, with its own pool (we pass `max: 5`), separate from our
  postgres.js pool; its tables go in `public` (unqualified), which is why ours live in schema
  `bord`. Schema is versioned in `board_meta` (currently 1); `migrate()`/`autoMigrate` apply it
  under an advisory lock. Every write goes through the SQL function `a2_batch`.
- **Timers are in-process** without a scheduler (lease expiry, scheduled messages, retries).
  A restart drops pending ones; the worker must reconcile on startup (spec risk). Call
  `backend.close()` on shutdown (main.ts does).
- **Channels are lowercase** path segments: project `API` → `projects/api`.
- **Message ids are positions in the log** (decimal strings), not per-message counters and not
  dense: the first message isn't `1`. Treat them as opaque.
- **Idempotency `id`s** are per actor; `key:…`, `sync:…` and UUIDv8 forms are reserved.
- **Labels**: keys are lowercase `[a-z0-9][a-z0-9_.-]{0,63}`, values ≤256 chars; the `board.`
  prefix is reserved (`board.task` mirrors task state).
- **Blob store**: we implement only `put`/`get`, which caps attachments at 4 MB. Board's direct
  uploads (`uploadUrl` + `head`, up to 100 MB) need a URL that enforces `maxBytes` and refuses
  overwrites — a presigned S3 POST policy, not a presigned PUT. Left for later.
- **Forwarding bodies** into `team.fetch` from Node needs `duplex: "half"` on the new Request.
- **`x-board-can` narrows** a caller (we use it for project-scoped agent keys); a narrowed caller
  can't register watchers or keep sync records.
- **SSE** (`GET /api/board/events` with `accept: text/event-stream`) streams fine through the Next
  rewrite; without that accept header it's a long-poll answering JSON.

## Stubbed in the foundation

Implemented end to end: `health`, `me`, `devLogin`, `devLogout`, `listUsers`, `getUser`,
`listProjects`, `createProject`, `getProject`, `listIssues`, `createIssue`, `getIssue`, the board
mount, the gateway (messages, threads, tasks), mock auth, seed. (Since then: better-auth.) Every other contract route
answers 501 `not_implemented` after its access check.

# bord architecture

How the foundation is put together, and the contract the parallel workstreams build on.
Read [mvp-spec.md](./mvp-spec.md) first for the product.

## Layout

```
apps/
  web/        Next.js 16 + shadcn + ui-sdk. UI only. /api/* is proxied to the api (next.config.ts).
  api/        Hono on @hono/node-server, :4000. REST API and event stream under /api/v1.
  worker/     Inbox fan-out, webhook delivery and lease expiry.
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

For production see [the VPS deployment guide](deployment.md). Caddy routes API requests directly and serves the standalone Next.js build on the same origin. The commands below are for development.

```bash
pnpm install
cp .env.example .env
docker compose up -d
pnpm db:migrate        # Bord schema, including native collaboration tables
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
  `?state=a,b` and repeated params; ids are UUIDv7; timestamps ISO strings; message and task ids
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
- The first person to sign up on an empty development install becomes `admin`. The production API requires an active admin before enabling registration.
  Sign-up is open in dev and closed in production unless `BORD_AUTH_ALLOW_SIGNUP=true`.
  **`pnpm user <username> [--name … --email … --role admin]`** creates a person or resets a
  password (random, printed once, or `--password-stdin`) and signs them out everywhere; it's how
  the first admin gets in on a closed install. After that, admins manage people in the web
  (**Settings → People**) or over the API (see "People and roles" below).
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

## Native collaboration

The API authenticates people and agent keys before calling the domain services. A scoped
agent can only see its project. The stored actor snapshot preserves attribution after a key
is revoked. `boardActorId`, `boardThreadId` and `boardChannel` remain public identifiers.
They require no external server. The former raw protocol and its clients are retired.

### Writes and locking

- Projects allocate issue numbers. An issue root, task, comment or history entry receives a
  decimal string ID from `bord.message_id_seq`. A public ID is distinct from a replay cursor.
- Task mutations lock the issue before the task. Creation first takes a shared project lock
  to read its current approval policy. A gated task starts blocked. Only completed prerequisites
  satisfy `task_dependencies`. Retrying a failed task keeps its ID, assignment and edges.
- PostgreSQL supplies the clock after the lock is acquired. A claim increments the epoch
  and returns a random token once. The database keeps its digest. Subsequent writes check
  the authenticated holder, epoch, token and deadline. Expired claims can be reclaimed
  immediately. The worker also sweeps the deadline index on startup and periodically.
- An issue transitions from backlog or todo to in progress on claim and from in progress
  to review when the last outstanding task completes. Other manual state changes survive.
  Open questions control `needsInput` independently of approvals.
- A single transaction commits the domain change, public activity, derived state and
  `event_log` entries. Publication is serialized by a transaction advisory lock acquired
  in both tables' BEFORE INSERT statement triggers before sequence allocation. Keep both
  sequences at CACHE 1. Acquire domain locks first, keep the transaction short and keep
  external I/O outside it. This global lock can limit throughput under heavy write load.

### Reads and delivery

The issue timeline and Activity use indexed `bord.activity` positions. Discussion content
and task replies live in `bord.messages`. The public feed excludes private inbox and
administrative events. The web app shares one SSE connection at `/api/v1/events` and reads
Activity from its own cursor on open, reconnect and issue events. PostgreSQL NOTIFY wakes
readers. Persisted rows and fallback reads cover lost notifications.

Each API pool shares a live event reader. It resolves actors once per batch
and checks visibility per subscriber. A slow reader pauses when its queue
fills and catches up from the event log. A reconnect can supply the last
received event ID. Older replays use a separate filtered query so they cannot
hold up current subscribers.

List endpoints use keyset cursors. Preserve filters and sort order between
requests. A mutable sort key can move across the cursor, so the web client
deduplicates loaded rows and refreshes on changes. Issue history defaults to
ascending order. The web client fetches descending pages and presents the
loaded entries chronologically.

PostgreSQL triggers maintain task counts in `bord.issue_task_counts`.
The sidebar and collapsed agent dock share `GET /api/v1/pulse/summary`.
It computes expired leases at statement time, even if the worker is offline.
Full Pulse still computes the detailed queues and dependency graph on demand.
Only attributed actions advance `tasks.last_actor_at`.

The worker locks each consumer's cursor, applies a batch and advances its position atomically.
Inbox and webhook enqueue operations have unique source keys. Webhook workers
claim due deliveries in rounds across hosts with `SKIP LOCKED`. A claim token
prevents a late response from overwriting another worker's retry. Delivery is
at least once, so receivers should deduplicate by `x-bord-delivery`.
Project-scoped file downloads resolve metadata
in PostgreSQL and stream bytes from the existing S3 bucket via `/api/v1/attachments/:attachment`.

For an existing installation use [the migration guide](./board-import.md). Migration 0006
leaves the old tables intact. It marks a populated installation as awaiting import and
the API and worker check this marker at startup.

## Ownership map

API routes and services implement the schemas in `packages/contracts`. Every new route
also needs an SDK method and a handler registered in `apps/api/src/routes/index.ts`.
The web app, CLI and MCP server use that SDK. Database schema changes live in
`packages/db/src/schema.ts` and versioned Drizzle migrations. The worker shares task
operations with the API.

## Retrying creates

For issue, task and comment creation, pass a unique `Idempotency-Key` header or
`{ idempotencyKey }` in the SDK call options. The key is scoped to the authenticated
person or agent key and the operation. Reusing it with different input yields HTTP 409.
A retry returns the existing resource in its current state. A create-with-claim
returns its secret only on the original successful call. A replay returns
`claim: null`. If the first response was lost, wait for expiry before reclaiming.

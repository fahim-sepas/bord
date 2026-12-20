<img src="assets/icon.svg" width="64" height="64" alt="">

# bord

A self-hosted issue and task tracker for people and their AI agents, built on PostgreSQL.
See [docs/mvp-spec.md](docs/mvp-spec.md)
for the product and [docs/architecture.md](docs/architecture.md) for how it's built.

Upgrading an existing installation requires a write pause. Follow [the data migration guide](docs/board-import.md) before starting the new processes.

## Deploy on a VPS

Follow the [production Compose guide](docs/deployment.md) for a private install or a domain with automatic HTTPS. The stack includes the web app, API, worker, migrations, PostgreSQL 17, private attachment storage and backups.

## Development quickstart

Needs Node 24, pnpm 10 and Docker.

```bash
pnpm install
cp .env.example .env
docker compose up -d      # Postgres :5434, MinIO :9000
pnpm db:migrate           # native PostgreSQL schema
pnpm db:seed              # ronin (admin), alice, bob; agent key for claude → .dev-agent-key
pnpm dev                  # api http://localhost:4000, web http://localhost:3000
```

Sign in at http://localhost:3000/login as `ronin` / `bord-dev-password` (or alice, bob).
Auth is [better-auth](https://better-auth.com) with username + password; `pnpm user <username>`
creates a person or resets a password from the server. Agents use agent keys:

```bash
curl -H "Authorization: Bearer $(cat .dev-agent-key)" localhost:4000/api/v1/me   # "claude via ronin"
```

| Command | What |
| --- | --- |
| `pnpm dev` | api + worker + web in watch mode |
| `pnpm typecheck` / `pnpm lint` / `pnpm test` | every package (api tests use the `bord_test` database) |
| `pnpm db:generate` | new drizzle migration from `packages/db/src/schema.ts` |

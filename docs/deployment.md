# Run Bord on one VPS

Use a clean Linux host with Docker Engine 25+ (including BuildKit), Docker Compose
plugin 2.24.4 or newer, OpenSSL, and a shell. Run the commands as a user with
Docker access. Enable Docker at boot (on systemd, `sudo systemctl enable --now docker`).
Allow space for build cache, database growth, uploads and local backups. The first
build needs outbound access to Docker Hub, npm and Google Fonts. Node and pnpm
run inside the build.

Use a release checkout or extract the deployment archive into a permanent directory
and run commands from there. The archive includes the application source and migrations.
Keep the directory available because Docker mounts configuration files from it.

```sh
mkdir -p "$HOME/bord"
tar -xzf bord-vps.tar.gz -C "$HOME/bord"
cd "$HOME/bord"
docker compose version
```

This distribution creates a new installation in the `bord-vps` Compose project.
It ignores the development environment and uses its own named volumes. Plain
`docker compose up` from a full checkout starts development infrastructure.
Use `./deploy/bord` for every production command. For legacy installations with
historical messages, follow [the import guide](board-import.md) on a rehearsal
copy before cutover. Never attach a running installation's volumes to this stack.

## Install with HTTPS

Point a DNS A record at the VPS. Only set AAAA if IPv6 reaches the same server.
Allow inbound TCP 80 and 443 to Caddy, and keep SSH available for administration.
Use a dedicated hostname with no path prefix. Keep other HTTP servers off those ports.
Replace the example domain, username and email.

```sh
./deploy/bord init bord.example.com
./deploy/bord up
./deploy/bord admin owner owner@example.com
curl -fsS https://bord.example.com/healthz
```

Caddy obtains and renews the certificate. Initial issuance can take time even after
the internal checks pass. Sign in at `https://bord.example.com/login` with the
generated password shown once in the terminal. Store it privately, then change
it in Settings → Account. Create your first project in Settings → Projects and
invite teammates by creating their accounts in Settings → People.

## Private installation without a domain

Omit the domain on a fresh install. Only loopback port 8080 is published.
For a different port, prefix the init command with `BORD_LOCAL_PORT=18080`
and use that port on both ends of the tunnel.

```sh
./deploy/bord init
./deploy/bord up
./deploy/bord admin owner owner@example.com
curl -fsS http://localhost:8080/healthz
```

On your computer run `ssh -N -L 8080:127.0.0.1:8080 user@vps` and visit
`http://localhost:8080/login`. Use the exact origin, including the port.
Tunnel users share an IP rate limit. To switch to a domain later, prepare DNS
and ports as above, edit only `BORD_ORIGIN=https://bord.example.com` in
`deploy/.env.production`, and run `./deploy/bord up`. The wrapper selects
the HTTPS override automatically. Sign in again at the new origin.

## Secrets and access

- `init` creates a mode 0600 file at `deploy/.env.production` and refuses to
  overwrite it. Back it up privately. Keep generated credentials stable across
  restarts and upgrades. Changing the environment alone cannot rotate existing
  PostgreSQL passwords. Keep Docker access restricted. Docker inspection and
  expanded Compose configuration can reveal credentials.
- Production always runs Better Auth. No development users or agent keys are
  seeded. The admin command only creates a new account and refuses existing
  usernames. To deliberately reset an existing person's password and end
  their sessions, run `./deploy/bord compose exec api node apps/api/src/user.ts owner`.
- Public registration is closed. After an active admin exists, you can set
  `BORD_SIGNUP=true` and run `./deploy/bord up` to let anyone register as a
  member. Set it back to `false` and rerun to close it. An empty installation
  with registration enabled refuses to start the API. Disable it before bootstrap.
- Caddy is the public entry point. It overwrites X-Real-IP and routes /api/*
  and /healthz directly to the API. SSE is streamed, and session cookies and
  downloads use the web origin. Place Caddy directly at the network edge to
  preserve per-client rate limits. Only Caddy publishes ports.
- MinIO is private. Startup creates the bord-board bucket and a read-only
  account for Bord. Bord serves imported attachments by authenticated ID.
  This version has no application upload route. A historical import needs
  both the object keys and matching metadata in PostgreSQL.

## Operations

```sh
./deploy/bord compose ps -a
./deploy/bord compose logs --tail=100 migrate bucket worker api web proxy
./deploy/bord compose down
./deploy/bord up
```

The first two commands inspect status and logs. The last two recreate the
containers with downtime. Never use `down -v` or prune the volumes. PostgreSQL 17,
MinIO and Caddy certificate state have separate persistent volumes.
Long-running containers restart unless explicitly stopped. A Docker restart
does not rerun migrations. Run `up` after every release or config change.

Expect migrate and bucket to exit with code 0 and six healthy services.
Startup waits for the worker to initialize its event cursors before serving
requests. The worker checks recent successful event, webhook and lease passes.
The API probe reads PostgreSQL. Docker reports unhealthy services, so inspect
logs if a probe fails. If a migration fails, keep writers stopped and resolve
the error before retrying. For HTTPS issues check DNS, firewalls, port conflicts
and proxy logs. Validate the actual public URL separately.

## Back up and restore

Run a backup from a healthy stack. Pause external writers and let outstanding
work finish. Choose a **new directory outside the checkout**.

```sh
./deploy/bord backup "$HOME/bord-$(date +%Y%m%d-%H%M%S)"
```

The command stops traffic, workers and MinIO, runs pg_dump, archives the stopped
object volume, copies the private environment and then resumes the stack. Allow
downtime proportional to data size. A backup needs all four files including
`.env.production` and the `complete` marker. On error, check disk space and
logs, discard incomplete copies and run `./deploy/bord up` if still stopped.
Encrypt backups and keep off-host copies with the matching release. Caddy can
reissue certificates. Test recovery periodically.

On a **fresh host** with that release, copy the entire trusted backup directory
including hidden files. Run these commands before init or up.

```sh
backup="$HOME/bord-YYYYMMDD-HHMMSS"
install -m 600 "$backup/.env.production" deploy/.env.production
./deploy/bord restore "$backup"
./deploy/bord up
```

Restore refuses existing database or object volumes. For a rehearsal, use
a separate host or export `BORD_PROJECT=bord-vps-rehearsal` and
`BORD_ENV=/absolute/private/path/.env.rehearsal` for **every** command.
Copy the backup environment to that path, change BORD_ORIGIN to
`http://localhost:18080` and BORD_LOCAL_PORT to `18080`. Isolate outbound
webhooks before starting a restored production copy. Verify login, an existing
issue, a private download and a fresh assignment notification.

## Upgrade or roll back

For an existing native Compose install, rehearse on a backup first. Pause writes
and drain outstanding work. In the current directory run the following.

```sh
./deploy/bord backup --offline "$HOME/bord-before-upgrade"
./deploy/bord compose down
```

Keep the old release and backup. Extract the new release into a fresh directory,
copy the previous private environment there with mode 0600, keep the same
Compose project name and run the following from the new directory.

```sh
./deploy/bord compose pull postgres minio proxy
./deploy/bord compose build --pull
./deploy/bord up
```

Startup builds the application, stops old writers, applies pending Drizzle
migrations and starts the matching worker, API, web and proxy. Keep PostgreSQL
on major version 17. Verify health, sign-in, live updates and a download before
reopening traffic. If the upgrade fails, stop the new stack and restore the
pre-upgrade backup with the previous release in a fresh project or on a fresh
host. Preserve failed volumes for diagnosis. Reconcile later writes separately
if users have already resumed work.

# Migrating historical collaboration data

Fresh installations only need `pnpm db:migrate`. Upgrades need the existing Bord users,
projects, issues and event log **and** the legacy messages. An export alone cannot
rebuild the application. No legacy protocol is served after cutover.

## Rehearse before cutover

1. Restore a database backup, including the `bord` and `public` schemas, to an isolated
   PostgreSQL instance. Retain the corresponding object storage backup. Keep the old
   app and the new app stopped on this copy.
2. Install the workspace with `pnpm install --frozen-lockfile`. Install the
   [one-time exporter](../tools/board-export/README.md) separately. Only that tool
   uses `@vercel/board@0.64.0`.
3. Set `BOARD_SOURCE_URL` to the restored database and `DATABASE_URL` to the copy
   being upgraded. Normally these point to the same copy. Keep credentials out of
   command arguments. The exporter and importer hold the snapshot in memory.
   Measure memory and elapsed time on a representative backup.
4. Use a private directory outside the repository for the export and reports. They
   contain confidential discussion content, actor identities and task history.

```sh
umask 077
mkdir -p "$HOME/bord-cutover"
snapshot="$HOME/bord-cutover/collaboration.json"
node tools/board-export/export.ts --out "$snapshot"
pnpm db:migrate
node packages/db/src/import-board.ts --input "$snapshot" --dry-run
```

Apply **all** migrations through 0008. Migration 0006 creates the native tables
and checks `public.board_messages`. Migration 0008 also checks `bord.board_messages`,
the default location when the database role is `bord` and its schema exists.
If both contain messages, stop and resolve the source schema before upgrading.
Use the original role and search path for export. With legacy data present,
the `legacy-import` cursor stays at `0` until import completes, blocking the new
API, seed and worker. The old tables stay in place. A dry run rolls back data
writes. PostgreSQL sequence values can
still advance, leaving harmless gaps.

Review every export and dry-run warning before applying the import. Compare the
exported counts with the source. Check unmapped channels, orphan tasks and deleted
issues individually. The importer rejects missing creation history, mismatched live
issue roots, invalid dependencies and unresolved active claims. On an in-place upgrade
it also checks current message versions against the legacy tables. Lost history
requires a more complete backup. Pending schedules must be canceled or drained.

## Apply and validate

```sh
node packages/db/src/import-board.ts --input "$snapshot" \
  --report "$HOME/bord-cutover/import-report.json"
```

The importer writes the collaboration rows and migration markers in one transaction.
It reserves IDs above the imported range. It never inserts historical events into
`event_log`, inbox items or webhook deliveries. The same snapshot is a no-op on
retry. A different snapshot or existing native collaboration data stops the import.

- Compare tasks, ordered dependencies, result notes, actor attribution, approvals,
  question replies and comment mentions. Check archived issues and sample old edits
  with their diffs in the issue timeline. Check the feeds from restricted agent keys.
- Issue and task roots are represented by their native records. Edits become activity
  entries. Message counts therefore differ from the export. Historical channel posts
  remain visible in Activity. Deleted bodies stay redacted. Retain the snapshot for
  version history and legacy-only metadata. Scheduled posts and reactions are not
  implemented as native operations.
- Verify `legacy-import` is `1` on upgrades, `legacy-snapshot` contains a fingerprint,
  and `bord.message_id_seq` covers the imported positions. Compare the outbox, inbox
  and delivery counts before starting the worker.
- Attachment metadata uses the original key `board/attachments/<id>` in the existing
  S3 bucket. The tool does not transfer or verify bytes. Check object sizes and
  authenticated downloads at `/api/v1/attachments/<id>`. Check that users outside
  the project scope receive 404.
- Start the worker before opening writes. Check `/healthz`, then validate reads in
  the SDK and web UI. Old Activity cursors must be reset. The web client does this
  automatically. Test the full claim, answer, reclaim and completion flow on the
  rehearsal copy.

## Final cutover and rollback

Pause writes and stop new claims. Finish or release active leases, drain or cancel
scheduled posts, drain worker consumers and stop the old API and worker, including
timers. Back up the database and object store again. Repeat the export, migration,
dry run, import and validation on this final snapshot. Deploy API, worker and web
together. Resume writes only after validation. Keep the backup and legacy tables
read-only for the recovery window.

If validation fails while writes are paused, restore the pre-cutover backup and
restart the old version. After accepting native writes, reconcile those changes
before reverting.

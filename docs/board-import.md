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

Apply **all** migrations through 0012. Migration 0006 creates the native tables
and checks `public.board_messages`. Migration 0008 also checks `bord.board_messages`,
the default location when the database role is `bord` and its schema exists.
If both contain messages, stop and resolve the source schema before upgrading.
Migration 0009 adds the partial unique index enforcing unordered `blocks` and
`relates_to` pairs; if opposite-direction duplicate rows already exist, it fails
with a conflict count instead of deleting them. Resolve those rows manually and
re-run the migration. Its one-time cleanup of legacy unread `needs_input` notices
skips completely while `legacy-import` is `0`, because `bord.tasks` is still empty
before import. Use the original role and search path for export. With legacy data
present, the `legacy-import` cursor stays at `0` until import completes, blocking
the new API, seed and worker. The old tables stay in place. A dry run rolls back
data writes. PostgreSQL sequence values can still advance, leaving harmless gaps.

Migration 0010 builds pagination indexes. Migration 0011 backfills the last
attributed task action and per-issue counters, then installs triggers to maintain
the counters as tasks change. Migration 0012 adds a webhook claim token and a
partial index for pending deliveries. Allow time for blocking index builds and
the task backfill. Stop old workers before upgrading so they cannot settle a
delivery after another worker takes over its claim. Start the matching API,
worker and web versions after migration and import. Existing native installations
only need migrations. Clients should restart list pagination after upgrading
because old offset cursors are invalid.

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
`event_log`, inbox items or webhook deliveries, and it does not modify existing
`inbox_items` rows. The same snapshot is a no-op on retry. A different snapshot or
existing native collaboration data stops the import.

After import completes (`legacy-import` is `1`), repeat the migration's conservative
legacy notice cleanup deliberately, since the migration skipped it during the
in-progress upgrade. It only marks unambiguous legacy unread `needs_input` notices
read (both `task_id` and `request_kind` null) on issues with no remaining blocked
task; it preserves ambiguous, pending and modern notices, and still skips if
`legacy-import` returns to `0`:

```sql
UPDATE bord.inbox_items AS i
SET read_at = now()
WHERE i.kind = 'needs_input'
  AND i.read_at IS NULL
  AND i.task_id IS NULL
  AND i.request_kind IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM bord.worker_cursors AS w
    WHERE w.name = 'legacy-import'
      AND w.position = '0'
  )
  AND NOT EXISTS (
    SELECT 1
    FROM bord.tasks AS t
    WHERE t.issue_id = i.issue_id
      AND t.state = 'blocked'
  );
```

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

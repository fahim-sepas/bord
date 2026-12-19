# H1 · Prevent missed events with PostgreSQL

> Historical review of `829b30c`. Source locations refer to that revision. See the [current architecture](./architecture.md) for the implementation.

**Recommendation for Bord at its current scale** — assign each event ID inside a PostgreSQL trigger that takes a transaction advisory lock first. This preserves the numeric cursors used by SSE, the inbox worker and webhooks. It needs no extension, daemon or additional database. This is a tested proposal, with no changes applied to the application or its databases.

## Why this works

A reader that sees event 24 must be able to advance past 23 safely. Today a writer can reserve 23, pause, then commit after another writer has committed 24. The worker (`apps/worker/src/event-log.ts:12`) waits ten seconds before assuming a gap is permanent. The SSE reader (`apps/api/src/services/events.ts:216`) advances immediately. No fixed timeout establishes that the first transaction ended.

With one [transaction advisory lock](https://www.postgresql.org/docs/17/functions-admin.html#FUNCTIONS-ADVISORY-LOCKS), writer B waits **before** allocating its ID until A commits or rolls back. On commit, A's events become visible before B can publish. On rollback, [unused sequence values](https://www.postgresql.org/docs/17/functions-sequence.html) leave harmless gaps. A reader can safely continue with `id > cursor ORDER BY id`. This property requires the same lock for every project because the cursor is global.

Both appendEvent (`apps/api/src/services/events.ts:29`) and recordEvent (`apps/api/src/services/derived-state.ts:67`) accept pooled or transactional handles. A separate lock query on a pooled handle can finish its transaction before the insert. [A trigger runs inside the insert transaction](https://www.postgresql.org/docs/17/trigger-definition.html) and covers both paths, including standalone inserts.

## SQL prototype

The existing serial default must be removed because a row trigger would otherwise receive an already allocated ID. Retain the owned sequence. Use [CACHE 1](https://www.postgresql.org/docs/17/sql-createsequence.html) so a session cannot return an older reserved ID after another writer commits. The two integer constants below are a proposed application-wide lock key. Reserve them for this purpose.

```sql
BEGIN;
LOCK TABLE bord.event_log IN ACCESS EXCLUSIVE MODE;
ALTER SEQUENCE bord.event_log_id_seq INCREMENT BY 1 CACHE 1 NO CYCLE;
ALTER TABLE bord.event_log ALTER COLUMN id DROP DEFAULT;

CREATE FUNCTION bord.assign_event_id() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id THEN
      RAISE EXCEPTION 'event id is immutable';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id IS NOT NULL THEN
    RAISE EXCEPTION 'event id is generated';
  END IF;
  PERFORM pg_advisory_xact_lock(1651470948, 1);
  NEW.id := nextval('bord.event_log_id_seq'::regclass);
  RETURN NEW;
END $$;

CREATE TRIGGER assign_event_id
BEFORE INSERT OR UPDATE OF id ON bord.event_log
FOR EACH ROW EXECUTE FUNCTION bord.assign_event_id();
COMMIT;
```

This standalone example assumes the sequence's next value already exceeds every issued cursor. Use the migration runner's transaction boundaries when adapting it for Drizzle.

## Integration and rollout

1. **Shorten the locked part first.** Acquire domain locks before the first event insert. Finish Board calls before assigning the ID. Archive and restore (`apps/api/src/services/issues.ts:411`) currently append before labeling the Board root. Refactor the helper to finish the reply and labels before appending. This only reduces lock duration. The separate Board transaction still has the H5 failure mode.
2. **Drain existing writers and recycle pooled connections.** During the cutover, verify the sequence's next value is above both the maximum stored ID and persisted inbox and webhook cursors. Never rewind it. Keep event IDs immutable, allow message ID corrections (`apps/api/src/services/derived-state.ts:156`), and restrict sequence resets and trigger changes to the migration role. Update the Drizzle declaration (`packages/db/src/schema.ts:317`) and migration metadata so subsequent migrations preserve trigger-generated IDs. Test both an upgrade and a fresh database.
3. **Install the trigger before simplifying readers.** Keep the SSE head (`apps/api/src/services/events.ts:111`), worker head (`apps/worker/src/event-log.ts:28`) and existing resume tokens. Remove the worker's gap timer and contiguous-ID check only after all inserts follow the new rule. Keep [NOTIFY](https://www.postgresql.org/docs/17/sql-notify.html) as a wake-up signal and retain periodic reads for reconnects. Leave the worker's intentional first-start policy explicit.
4. **Monitor blocking.** Track insert wait time, transaction duration after the first append, pending worker lag and deadlocks. An archive operation paused after its first event would delay unrelated writers. If this becomes material, use the publication alternative below.
5. **Reconcile historical misses separately.** Compare historical events with durable delivery records before replaying anything. Existing inbox rows lack source event IDs, so a blind replay risks duplicate notifications. H2 still requires ownership of consumer cursors and idempotent fan-out before scaling worker replicas.

## Evidence and remaining tests

I applied Bord's six SQL migrations to a disposable PostgreSQL 17.11 instance and exercised the event table through separate sessions.

- **Baseline** — while writer A held ID 1 open, a third session saw B's ID 2. Advancing to 2 lost 1 on the next read.
- **Advisory lock** — with A held open for 11.5 seconds, a reader at 10.4 seconds saw neither new event. B was waiting. After commit the reader saw 16 then 17. In a rollback test, B committed after the abandoned ID and readers could skip the gap.
- **Integrity** — a two-row insert returned consecutive IDs. Explicit IDs and ID rewrites failed. Updating a message ID succeeded.
- **Contention** — eight concurrent clients completed 800 inserts with 800 unique IDs and zero transaction failures. Holding the transaction for an artificial 2 ms after each insert produced 17.2 ms mean transaction latency. This was a local contention probe on temporary storage. Production capacity remains unmeasured.
- **Counter alternative** — a transactionally updated singleton counter also passed the two-writer commit and rollback tests. It reused the rolled-back number.

Before shipping, exercise the real SSE and worker paths together. Assert that filtered reconnects across a multi-event transaction receive every matching event, a missed notification is recovered by polling, and both consumers survive restart during a rollback gap. Check that the application can still use `INSERT … RETURNING id` after upgrading. The SQL tests above do not establish end-to-end delivery.

## Alternatives considered

| Approach | When to choose it | Main cost |
| --- | --- | --- |
| [Singleton counter row](https://www.postgresql.org/docs/17/transaction-iso.html#XACT-READ-COMMITTED) updated with `UPDATE … RETURNING` | Prefer database row locks and transactional number allocation. | Same global serialization, plus a row update per event. Bord tolerates gaps, so reusing rolled-back numbers offers little benefit. |
| Ordered publication in the existing worker | Writers need to stay concurrent even while one transaction stalls. | SSE depends on worker availability and gains publication latency. Add a nullable unique publication position and a partial index on unpublished rows. [Lock a singleton head row](https://www.postgresql.org/docs/17/explicit-locking.html#LOCKING-ROWS), then in a fresh read-committed statement select a bounded batch of committed unpublished rows, assign positions, advance the head and notify in one transaction. Resume by publication position. Never exclude unpublished rows by their source ID. Backfill old positions from IDs during a drained cutover. |
| [Transaction snapshots](https://www.postgresql.org/docs/17/functions-info.html#FUNCTIONS-PG-SNAPSHOT) | A composite cursor and delays from unrelated long transactions are acceptable. | Requires an immutable writer transaction ID and ordering by transaction ID plus event ID. Filtering on snapshot age while retaining ID-only ordering can still skip a late event. |
| [Logical decoding](https://www.postgresql.org/docs/17/logicaldecoding-explanation.html) in the current worker | A deployment already operates replication slots and needs a general change stream. | Requires slot and WAL retention monitoring, replay deduplication and a new cursor strategy. These operational costs are hard to justify for this one table. |

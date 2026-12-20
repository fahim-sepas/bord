# Correctness and scalability after the native cutover

This plan starts at `27c94b5`. The [original findings](./correctness-scalability-review.md) refer to the earlier Board backend. Use PostgreSQL 17, the existing API, worker and clients. Run the phases in order. Each phase needs a review of its diff and regression tests before work starts on the next. Exercise migrations on fresh databases and restored copies. Keep test fixtures and webhook traffic away from the live installation.

## 1. Correctness

- Enforce uniqueness of relation type and unordered endpoint pair for blocks and relates_to. Keep the direction in the row. Preserve duplicate_of semantics and return 409 to the losing transaction. Report existing conflicts before adding the index. Test two requests that pass both prechecks before either insert completes.
- Resolve legacy unread needs_input items missing both task and request kind only when their issue has no blocked task. Test ambiguous and modern notices as negative controls.
- Preserve the predecessor and a unique request key per task plan step through partial failure and lost responses. Scope request keys for issue, comment and task creation to the logical submission. Rotate on a new intent. Test repeated identical text, edits, parallel plans, partial successes and cancellation.
- Calculate Kanban neighbors within the moving card's project. Support state changes without an eligible neighbor. Keep provisional rank calculations consistent with the API.
- Reopen the original failed task. Preserve its ID, assignment, labels, guidance and dependents. Keep the person-only permission boundary in MCP.

## 2. Pagination

- Replace offsets with versioned, validated cursors over the exact SQL sort tuple. Include the ID tie-breaker, mixed directions, null dates, nullable inbox event IDs, numeric task IDs and full database timestamp precision. Preserve project and user filters on every page. Reject malformed or mismatched cursors. Test every sort across ties, concurrent inserts and deleted anchors.
- Keep the API timeline's ascending default. Offer a recent-first query for the web with a matching backward cursor over the indexed issue history. Render selected pages chronologically and allow loading older entries.
- Use paged React Query caches, stable ID deduplication, visible continuation, loading and retry controls. Update optimistic writes, rollback, prefetch and secondary consumers. Counts and search must account for unloaded rows. Test beyond the former caps and after invalidations. Explain how reordering during traversal affects results.

**Client rollout.** Restart pagination on upgrade. Old offset cursors are invalid. Keep the same filters and sort while passing each returned `nextCursor` to the next request. Start a new traversal after changing filters. The default issue timeline order is oldest first. The web client requests `order=desc` and reverses the loaded history for display.

**Concurrent edits.** Each request sees committed rows at the time of the read. An insert before the cursor does not shift the next page, and deleting the anchor does not invalidate it. A row that changes sort position across the cursor can still reappear or be missed. The UI deduplicates loaded rows and refreshes after mutations and live events. A count ending in `+` is a lower bound. Use a consistent PostgreSQL snapshot for point-in-time exports.

## 3. Live updates

- Share one ordered event reader per database pool. Coalesce PostgreSQL notifications and retain a polling fallback. Read committed batches and resolve actors once. Advance a scan cursor past nonmatching rows independently of delivered event IDs.
- Preserve project, issue, event-type, admin and per-user visibility. Compare live filtering to SQL replay. Cover revoked credentials, empty scopes and private events. Coordinate initial catch-up and live delivery without gaps or duplicates.
- Bound buffering in bytes. Disconnect or pause slow readers and resume from the last received event ID. Test reconnects, cancellation, missed notifications, idle fan-out and a slow subscriber alongside a fast one. Release idle resources.

## 4. Pulse

- Separate the last attributed action time from task modification time. Backfill conservatively using attributable history and creation time. Track human and agent actions, including renewals. Lease expiry and automatic dependency release must not advance agent activity.
- Maintain small per-issue aggregates transactionally in PostgreSQL. Compute lease validity against database time even when the worker is down. Scope and aggregate by visible active projects and issues. Keep counts consistent with full Pulse across archives, approvals, failures, reviews, closed issues and empty workspaces.
- Expose a summary through contracts, API and SDK. Use it for the sidebar and collapsed agent dock. Fetch details on demand. Limit graph walks to displayed origins. Compare full and summary responses after writes, time passage and imports.

## 5. Worker throughput

- Keep transactional cursor ownership and bounded consumer turns. Claim due webhook deliveries with SKIP LOCKED, share capacity fairly across destinations and limit global and per-destination concurrency. Prevent one busy destination from filling the entire batch. Keep network operations outside transactions.
- Use a single attempt deadline covering name resolution and HTTP. Preserve destination restrictions, signatures, delivery IDs, attempt counts, database-clock retries and recovery of abandoned claims. Protect updates against stale claimants. Test slow and fast destinations together, retries, concurrent workers and restart recovery.

## 6. Load and recovery verification

- Run a repeatable isolated PostgreSQL workload covering large lists, long task chains, concurrent agents, multiple event subscribers, competing workers and simulated slow receivers. Record dataset sizes, query counts, latency percentiles, event-loop delay and publication lock waits where available.
- Require no missing events, duplicate inbox rows, regressing cursors or stale derived states. Check recovery after an interrupted batch. Examine plans for the critical reads. Investigate regressions before signing off.
- Recheck all migrations against a restored cutover snapshot, run workspace tests, typechecking, lint and an isolated web build. Record measured results and remaining operational limits separately from the acceptance criteria.

## Original review coverage

| Finding | Resolution in the native application |
| --- | --- |
| H1, lost events | PostgreSQL serializes event and activity ID allocation before insert. The shared reader advances over committed IDs and reconnects from a durable cursor. |
| H2, duplicate notifications and older cursors | The worker locks a consumer row and commits each bounded batch with its cursor. Source keys enforce uniqueness. |
| H3, stale derived state | The task change, issue state, history and outbox share a transaction. Lease validity is checked at read time. |
| H4, stranded dependents | People reopen the original task. MCP directs agents to wait for that ID to be reopened. |
| H5, duplicate roots | Creation uses one native transaction. Clients retain a request key across a failed submission and rotate it for a new intent. |
| Other correctness findings | Unordered relation uniqueness, assignment at event time, per-task input resolution, atomic rank and state changes, cursor pagination and resumable task plans cover the six medium findings. |
| S1 and S2, task history and Pulse | Task rows carry the actor and action time. Trigger-maintained counts serve the shell, and the graph walk starts only at displayed tasks. |
| S3, truncated work | Keyset reads preserve precision. The UI exposes continuation and retry, and searches unloaded issues on the server. |
| S4, subscriber reads | Live clients share event reads and actor resolution. Slow clients resume from durable history. |
| S5, receiver delays | The worker interleaves destinations, bounds parallel requests and uses one deadline for each attempt. |
| Standards and spec | Board moves use neighbors from the same project. Completion requires a nonblank result from people and agents. |

## Verification notes

These observations use a disposable PostgreSQL 17 instance. Timing samples describe the local fixtures only.

- Phase 1 verified a conflicting relation pair aborts migration, simultaneous opposite requests leave one row, and a lost response during a three-step task plan retains the original dependency chain on retry. The cleanup marked one unambiguous stale item read in a restored copy and deferred cleanup for a pending import.
- Phase 2 passed 327 workspace tests, typechecking, lint and a production web build. Each of the six issue sorts returned all 4,004 unique issues. Task, approval and inbox traversals returned 2,004, 1,001 and 601 rows respectively in the expected order. Both timeline directions matched all 2,006 entries. Fixtures included ties within a millisecond and inbox entries without source events.
- The numeric approval index served a page after task 30,000 in a transaction containing 50,000 approvals with the same timestamp. PostgreSQL read 201 rows for the 200-item page and its continuation check. The planner may still prefer a sort on small tables. Updated, created and manual issue scans also used their ordered indexes. Migration 0010 builds indexes transactionally, which can block writes during installation.
- Before Phase 3, a direct `eventStream` probe with 32 subscribers, 150 ms polling and 60 s heartbeats counted 128 selects during the first 520 ms and 32 selects for one batch of 40 actorless events. Half the subscribers requested only one of the two event types. All 960 expected deliveries arrived. This probe excludes HTTP authentication and per-request head lookups.
- Phase 3 passed 362 workspace tests. The same probe counted five initial and idle selects, one batch select and no reads after cancellation. All 960 deliveries arrived. With 5,000 events during an idle interval, a fresh subscriber needed three selects including the head lookup. The in-memory visibility predicate agreed with SQL on 106,920 decisions.
- A client with a 4,096-byte queue buffered 3,888 bytes while a peer consumed all 150 events. The default queue is 256 KiB. A single larger event can enter an empty queue to ensure forward progress. Older reconnects and backpressured clients can issue separate filtered replay queries. Clients should reconnect from the last received event ID. Authorization checks still run per stream on heartbeats.
- Phase 4 passed 371 workspace tests and an isolated production build. Aggregate counts matched the underlying rows after 120 concurrent inserts, updates and deletes, transfers between issues, cascading deletion and an import from a restored pre-cutover backup. A question without a request kind and an approval on the same issue counted as two blocked tasks and one approval.
- On 4,004 issues with 12,006 tasks, the summary was 241 bytes and took 6–9 ms across four local calls. The full response was 8,453,033 bytes and took 155–183 ms. Focus, Agents and the expanded dock still request the full response. The summary scans visible issue counters and checks expired claims. It matched detailed Pulse on all five datasets, including one with 1,001 pending approvals. Pre-migration renewals without attributable history cannot be dated exactly.
- Phase 5 passed 383 workspace tests. All 12 scheduling tests passed three consecutive runs. With 40 older deliveries to one simulated slow host, the old pass skipped the fast destination. The revised pass started it after 15 ms. A healthy single host processed 20 deliveries with at most two active at once. A stale claimant could no longer overwrite a newer retry. On 100,000 pending deliveries across eight hooks, the candidate query used the partial index to retrieve two rows per hook.
- Concurrency limits are per worker invocation. Multiple processes add capacity. The default is eight concurrent requests, at most two per normalized hostname. The 250 ms budget controls starting further groups of attempts. Each attempt gets its own 10 s deadline including DNS. A crash after a receiver accepts a POST can still cause a retry. Deduplicate by delivery ID at the receiver.

### Phase 6 results and reproduction

Run the [load check](../apps/api/test/load/run.ts) from the repository root against a fresh local PostgreSQL database. The example assumes a disposable local cluster with an authenticated role and access via the usual PostgreSQL client environment variables. Supply a URL with the same host, port, credentials and database as the one you create. Keep credentials out of the repository.

```sh
createdb --host=127.0.0.1 bord_load_trial1
BORD_LOAD_DATABASE_URL=postgresql://127.0.0.1/bord_load_trial1 pnpm --silent --filter @bord/api check:load
```

The runner migrates and populates the target and prints JSON. It exits unsuccessfully if any scenario fails. Use a new database name for each run. The runner leaves the database available for inspection. It requires a loopback URL naming a database matching `^bord_load_[a-z0-9_]+$` and rejects URL options, existing Bord schemas and user tables. Verification covered a missing URL, wrong database name, remote host, URL options, repeated run and populated database. The populated database retained its sentinel row and had no new Bord schema.

Two fresh runs took 4.52 and 4.54 seconds on Linux x64 with Node 24.22.2 and PostgreSQL 17.11 on tmpfs. The SDK called the in-process API with test authentication. Event streams used the service directly and webhook receivers were simulated. The measurements exclude real network latency, browser rendering and production disk I/O. Each table cell shows the range of the two runs' percentiles. Small samples give only a rough indication of tail latency.

| Operation | Samples per run | p50 ms | p95 ms |
| --- | ---: | ---: | ---: |
| Pulse summary | 25 | 9.2–9.9 | 10.6–10.8 |
| Full Pulse | 10 | 125.5–125.7 | 152.5–152.9 |
| Issues by priority, 200 per page | 20 | 9.0–9.2 | 12.9–13.1 |
| Issues by manual rank, 200 per page | 20 | 7.2–7.9 | 9.5–10.5 |
| Issues by latest update, 200 per page | 20 | 7.3 | 9.9–11.0 |
| Chain tasks by creation time and ID, 200 per page | 20 | 4.2–6.0 | 7.9–8.7 |
| Concurrent claim attempts, including conflicts | 60 | 86.4–94.2 | 110.8–121.0 |
| Concurrent completions | 20 | 37.6–40.2 | 62.1–62.9 |

- All 4,000 issues and 10,001 tasks contributed to the expected counts. The first task in the 4,000-task chain had 3,999 downstream tasks. The 250-byte summary matched the counts in the 4,428,958-byte full response. With a 10 ms sampling interval, p95 event-loop delay was 27.7–28.7 ms for the read scenario including setup, 11.1 ms for streaming and 10.5–10.7 ms for recovery. Peak delay reached 88.1 ms during the read scenario. Keep full Pulse on demand.
- The 32 subscribers received 11,186 expected events in order across full, filtered, quiet and paused clients. One client reconnected after 12 events and received the remaining 410. An insert without a notification arrived through polling. Each run counted 33 Drizzle select calls during the stream test, including actor resolution, idle polls and replay.
- Three agents contended for each of 20 tasks. Exactly 20 claims succeeded and 40 returned HTTP 409. All 20 completions put their 10 issues into review. A deliberately held publication lock produced one waiter visible in `pg_locks`. The inserts took 0.81–0.82 ms including the controlled hold. This only demonstrates serialization. Slow transactions holding that lock can still delay other publishers.
- An injected error at the inbox cursor write rolled back the batch. Two fresh workers processed the backlog in seven rounds with no observed cursor regression. Both reached the head. Each of the 12 assignments produced one inbox item and one change event. Two fast deliveries finished within 7.5 ms while the slow destination was held. All ten succeeded in one attempt each.
- Both the pre-cutover and native backups migrated through 0012. The legacy dry run left zero native tasks, the import produced 14, and a repeat kept 14. The two restored databases matched across 12 issues, 12 count rows, 14 tasks, seven dependencies, 106 activity entries, seven messages and 127 events. The 28 inbox items matched excluding read timestamps, with 21 unread in each copy. No attachments or webhook deliveries were present in those backups.
- The workspace passed 383 tests, typechecking, lint and an isolated production web build. Database schema generation found no drift. These checks used copies of the data. Apply migrations 0009–0012 as part of the application upgrade and restart client pagination.

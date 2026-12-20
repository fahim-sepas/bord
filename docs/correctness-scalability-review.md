# Bord correctness and scalability review

> Historical review of `829b30c`. Source locations refer to that revision. See the [current architecture](./architecture.md) and [resolution of each finding, load measurements and recovery tests](./correctness-scalability-plan.md#original-review-coverage).

Reviewed local `main` at `829b30c` on 2026-12-19, including the 11 commits ahead of origin/main. The review covers the API, Board integration, worker, PostgreSQL schema, and web data flows. The MVP (`docs/mvp-spec.md:3`) targets 2–20 people plus their agents. Even at that size, two concurrent requests or one interrupted write can cause lasting inconsistencies.

**Recommendation — keep a single active consumer per worker stream until H2 is fixed.** This reduces duplicate processing. H1, H3, H4 and H5 also occur with one worker. Fix those before relying on automatic retries and notifications for unattended work.

## High priority

### H1 · Committed events can vanish from live updates, inboxes and webhooks

**Reproduced with two PostgreSQL transactions.** I held event 23 open, committed 24, and read the stream. Its query returned 24. The worker also returned 24 when I advanced its clock argument by 11 seconds. After 23 committed, both readers returned zero rows after 24, although both rows existed.

The sequence (`packages/db/src/schema.ts:317`) assigns IDs on insert. SSE (`apps/api/src/services/events.ts:216`) advances immediately to the highest matching ID. The worker (`apps/worker/src/event-log.ts:12`) assumes a gap is permanent after ten seconds based on the later row's timestamp. Neither guarantees commit order.

**Proposed fix.** Acquire a PostgreSQL transaction advisory lock before allocating each event ID. This retains existing numeric cursors. See the [PostgreSQL proposal and test results](./postgres-event-ordering.md) for the tested SQL, rollout sequence, contention risks and alternatives.

### H2 · Concurrent workers duplicate inbox items and can move cursors backward

**Reproduced.** Running two worker instances against one assignment created two identical notifications. Both consumers (`apps/worker/src/worker.ts:37`) read the same cursor before starting their transactions. The cursor upsert (`apps/worker/src/cursors.ts:10`) accepts older positions and inbox rows (`packages/db/src/schema.ts:276`) lack a source event ID. The webhook delivery table already has a useful uniqueness constraint (`packages/db/src/schema.ts:368`).

**Fix and verify.** Lock the consumer row before reading the next bounded batch. Handle the batch and advance the position in the same transaction. Add uniqueness on source event, recipient and notification kind. Give the Board watcher equivalent ownership or deduplication. Race two workers and restart one mid-batch, then verify one item per recipient and a monotonic cursor.

### H3 · A failed derivation can leave issue state permanently stale

**Reproduced with an injected Board read failure.** A successful claim left the task `claimed` and the issue `todo`. Two watcher passes processed zero changes. The API (`apps/api/src/services/tasks.ts:675`) records the task version before deriving state. The watcher (`apps/worker/src/board-watch.ts:75`) treats that version as fully handled and skips it. It also records its own events before derivation. The state calculation (`apps/api/src/services/derived-state.ts:96`) reads tasks before it acquires the issue lock, leaving concurrent calculations free to apply old snapshots.

**Fix and verify.** Persist pending derivation work alongside the event. Serialize processing per issue, retain the claim or completion trigger, and mark work complete with the issue update. Test failure between recording and derivation, plus overlapping block and unblock operations. Preserve later manual state overrides.

### H4 · Retrying a failed task strands its dependents

**Reproduced through the SDK using the UI's exact operation order.** Task B depended on A. I failed A, created replacement C, canceled A, and completed C. B stayed `waiting` with A's ID in `needs`. Both Focus (`apps/web/components/focus/focus-view.tsx:1115`) and the task panel (`apps/web/components/issue/tasks-panel.tsx:765`) copy only the original task's upstream dependencies. They also drop labels and assignment. A failed cancellation leaves a replacement that a second retry can duplicate.

**Fix and verify.** Expose Board's existing reopen operation through the contract and SDK, and use it from both screens. Store retry guidance as a reply. Verify that retry preserves the original ID, labels and assignee, and that completing A releases B.

### H5 · Issue creation can leave two Board roots with the same issue key

**Reproduced by throwing immediately after Board accepted a post.** The Board root for CHECK-11 remained readable. The issue lookup returned 404. The next successful creation reused CHECK-11. The create transaction (`apps/api/src/services/issues.ts:223`) holds a project lock across a gateway request (`apps/api/src/board/gateway.ts:59`) that commits through Board's separate pool (`apps/api/src/board/index.ts:21`). Rolling back the issue also rolls back the number allocation. The Board post survives. Edit replies (`apps/api/src/services/issues.ts:491`) have the same split between stores.

**Fix and verify.** Persist the issue ID, reserved number and pending Board operation together before posting. Use a stable idempotency key across retries, finalize the link after success and retry pending operations after restart. Inject a lost response and verify one issue, one root and one creation event. This also shortens the project lock during bursts of creates.

## Other correctness findings

| Priority | Evidence and impact | Recommended change and regression check |
| --- | --- | --- |
| Medium | **Opposite relations race.** With both requests past their pre-check (`apps/api/src/services/relations.ts:111`) before either insert, both directions succeeded for `relates_to` and `blocks`. The resulting list showed two symmetric links and a two-issue cycle. Uniqueness (`packages/db/src/schema.ts:253`) is directional. | Add a unique index on type and the ordered pair of endpoint IDs for these two types. Keep the direction in the row. Race A→B and B→A and expect one success and one 409. |
| Medium | **Assignment notifications go to the wrong recipient.** I created an issue for Alice and reassigned it to Bob before a worker pass. Bob got two assignments and Alice got none. Creation (`apps/api/src/services/issues.ts:263`) omits the original assignee, so fan-out (`apps/worker/src/inbox.ts:35`) reads the latest owner. | Store assignment at event time, including an explicit null, and test delayed consumption. If only the current assignment matters, coalesce superseded notifications explicitly. |
| Medium | **Answering a question clears pending approvals.** I approved one task and its notice stayed unread. Answering a different question marked a second, still-pending approval read. The worker (`apps/worker/src/inbox.ts:53`) clears every `needs_input` item for the issue, including approval notices (`apps/worker/src/inbox.ts:77`). | Persist task ID and request kind. Resolve only the corresponding approval or question. Test two approvals and one question on one issue. |
| Medium | **Failed moves change rank.** With a simulated Board reply failure, the issue stayed in `todo` but its rank changed. The move (`apps/api/src/services/issues.ts:353`) commits rank before the state edit (`apps/api/src/services/issues.ts:388`). The web client (`apps/web/lib/queries.ts:310`) rolls back both locally. | Update rank and state in one transaction with the audit intent. Verify that a rejected move leaves both values intact after reload. |
| Medium | **Pagination repeats issues.** With page size one, I inserted an issue between requests and received CHECK-4 on both pages. The cursor encodes an offset (`apps/api/src/services/issues.ts:186`) into a mutable order. | Use keyset cursors with each sort's complete ordering tuple and ID. Deduplicate by ID in the client and use a snapshot where stable traversal across edits is required. Test inserts and deletions between pages. |
| Medium | **Partial batch retries lose sequencing.** By inspection, the task composer (`apps/web/components/issue/tasks-panel.tsx:356`) resets the previous task ID on submit and retains only the remaining text (`apps/web/components/issue/tasks-panel.tsx:375`) on failure. | Preserve the last successful predecessor when resuming the same plan. Fail step two of three, retry and verify step two still depends on step one. |

## Scalability findings

### S1 · Task metadata reads grow with event history

Task enrichment (`apps/api/src/services/tasks.ts:164`) fetches every matching change, sorts them and walks the results for the latest timestamp and non-null actor. The schema (`packages/db/src/schema.ts:330`) indexes issue ID, while this lookup filters by message ID. With 100,000 synthetic changes added, PostgreSQL scanned the event table and discarded **100,067 rows to return five** for one task. This also affects single-task reads, waits and the worker's version checks.

Add an index on `(message_id, id DESC)` for task changes, verify the actual prepared query plan, and select the latest change and latest attributed change in SQL. Page before enrichment where possible. Keep the actor's own timestamp separate so a system lease expiry (`apps/worker/src/reconcile.ts:61`) cannot inflate agent activity (`apps/api/src/services/pulse.ts:215`).

### S2 · Pulse recomputes the whole workspace and can hide work

Pulse (`apps/api/src/services/pulse.ts:114`) fetches all unarchived issues and starts a Board scan per live project concurrently. A failed channel read becomes an empty list, so a healthy-looking dashboard can omit blocked work. The sidebar (`apps/web/components/shell/app-sidebar.tsx:108`) subscribes to this query. Polling (`apps/web/lib/queries.ts:554`) and event refresh (`apps/web/components/live-updates.tsx:117`) repeat it per client.

Downstream counts (`apps/api/src/services/pulse.ts:40`) traverse dependencies from every task. A synthetic chain of 4,000 open tasks took **about 544 ms** for this synchronous function alone, the median of three local runs. This measures a worst-case graph in isolation.

Return a lightweight cached summary to the sidebar. Limit concurrent Board reads, expose incomplete results, and calculate reachability only for tasks that actually display a count. Measure response latency and event-loop delay with independent tasks as well as long chains.

### S3 · Page limits silently truncate work and repeat full reads

A mocked Board listing of 10,001 tasks returned exactly **10,000** through the shared reader (`apps/api/src/services/tasks.ts:243`). Pulse can miss the newest tasks even when older tasks are completed. The web helper (`apps/web/lib/queries.ts:54`) discards the remaining cursor after 10 pages, limiting issues, timeline entries and tasks to 2,000 each, inbox items (`apps/web/lib/queries.ts:522`) to 600 and approvals (`apps/web/lib/queries.ts:565`) to 1,000. The timeline is oldest first, so recent entries disappear first.

Each timeline page (`apps/api/src/services/timeline.ts:61`) collects the thread and scans up to 500 Board feed pages before slicing (`apps/api/src/services/timeline.ts:125`). Fetching ten pages can repeat that work ten times. Preserve continuation cursors through the UI, load recent history first, and maintain an indexed per-issue event history or a resumable merge of both sources. Test each cap plus one and count physical reads per page.

### S4 · Live updates multiply database work by connected clients

By inspection, one listener (`apps/api/src/services/events.ts:134`) wakes every stream. Each stream (`apps/api/src/services/events.ts:214`) independently queries PostgreSQL on each wake or every two seconds and advances only on matches. A quiet filter can rescan a growing range of unrelated events. Enqueueing (`apps/api/src/services/events.ts:192`) also ignores backpressure.

After H1, read committed batches once per API process, apply visibility rules independently to each subscriber, and keep a separate scan position for unmatched events. Bound slow-client queues and resume from the last delivered cursor. Test idle, busy and slow subscribers while counting queries and queued bytes.

### S5 · Slow webhook receivers delay unrelated deliveries

By inspection, the delivery loop (`apps/worker/src/webhooks.ts:99`) takes up to 20 rows and sends them serially. At the ten-second timeout (`apps/worker/src/webhooks.ts:150`), twenty timeouts consume about 200 seconds before DNS and database work. Separately, the event loop (`apps/worker/src/worker.ts:45`) drains inbox work to exhaustion before enqueueing webhooks. Sustained input can starve the second consumer.

Use bounded delivery concurrency with per-destination limits and an end-to-end deadline. Give each consumer a bounded batch per turn or an independent loop. Test one slow destination beside a fast one under continuous event traffic.

## Recent changes checked against repository guidance

### Standards

Per-project ranking (`docs/architecture.md:208`) conflicts with mixed-project saved boards (`apps/web/components/issues/issues-view.tsx:136`). The drop handler (`apps/web/components/issues/kanban-board.tsx:74`) sends both neighboring cards, and the API (`apps/api/src/services/issues.ts:342`) rejects a neighbor from any other project. Restrict reorder targets to the same project or offer state-only moves in mixed views. This is a code-path finding.

### Spec

H3 and H4 conflict with derived state and task dependencies (`docs/mvp-spec.md:55`). One additional discrepancy concerns completion proof (`docs/mvp-spec.md:58`). The direct Board guard (`apps/api/src/board/label-guard.ts:168`) checks the result note only for agents, while the architecture (`docs/architecture.md:228`) states Board itself allows omission. Apply the same nonblank result rule to people and agents and test both supported entry points. This last path was inspected statically.

## Verification and limitations

- `pnpm typecheck` passed across the workspace. `pnpm lint` passed for the web package, the only package with a lint script.
- `pnpm test` ran 261 tests. **260 passed and one failed.** The webhook DNS test (`apps/api/test/security-hardening.test.ts:311`) failed on all three isolated reruns, once at line 311 and twice at line 326. Both failures reported zero attempted deliveries.
- In 30 controlled inserts, the database default (`packages/db/src/schema.ts:359`) placed the new delivery just after the worker's millisecond cutoff (`apps/worker/src/webhooks.ts:87`) every time. All 30 were processed correctly on a second pass after 5 ms. Give both test fixtures an explicit past due time. Use the database clock for due checks and leases to avoid clock skew across hosts. The failing checks occurred before the worker made a DNS decision.
- Tests and probes used disposable PostgreSQL 18.7 databases and Node 24.22.2. The documented deployment uses PostgreSQL 17. The review excluded production data, browser interaction and sustained multi-user load testing. The timings describe local synthetic inputs only. No application code was changed.

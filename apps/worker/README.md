# bord worker

Background passes over bord's native event log and task leases. `pnpm dev`
starts it beside the api and web; alone: `pnpm --filter @bord/worker dev`.
Each pass is idempotent and lives in `src/worker.ts`; `src/main.ts` only loops
them.

| Pass | Every | What |
| --- | --- | --- |
| `processEvents` | 0.5s | `bord.event_log` → inbox items (`inbox.ts`) and webhook deliveries (`webhooks.ts`), one bounded batch per consumer |
| `deliverWebhooks` | 1s | POST due deliveries, retry with backoff, due checks on the database clock |
| `reconcile` | start, 60s | expire lapsed task leases through the api's `expireLeases(db)` |

It imports `services/derived-state.ts` (`recordEvent`) and
`services/tasks.ts` (`expireLeases`) directly (relative paths) and uses the
same PostgreSQL database as the api. No separate service or Board package is
involved.

## Event log consumers

One cursor per consumer in `bord.worker_cursors` (`inbox`, `webhooks`). A
consumer pass locks its cursor row, reads one bounded batch after the cursor,
handles each event and advances the cursor in the same transaction. Multiple
workers pointing at one database therefore serialize per consumer: no
duplicate inbox items, no duplicate webhook enqueues, and cursors only move
forward. On its very first run a consumer starts at the head (no replay of
history).

Event inserts acquire a shared transaction advisory lock before allocating
ids (`order_event_log` trigger), so a visible id implies every smaller id has
committed or rolled back. The reader simply takes `id > cursor` in order; it
does not wait on gaps. Inbox rows also carry `source_event_id` with a unique
`(source_event_id, user_id, kind)` index as a second guard against duplicate
delivery.

## Inbox

| Event | Item | To |
| --- | --- | --- |
| `issue.created`, `data.changes.assigneeUserId.to` is a user | `assigned` | that assignee |
| `issue.updated`, `data.changes.assigneeUserId` | `assigned` | the new assignee |
| `issue.updated`, `data.changes.state` | `state_changed` | assignee and creator |
| `issue.updated`, `data.changes.needsInput` → true | `needs_input` (question, with task id) | assignee, or creator |
| `issue.updated`, `data.changes.needsInput` → false | resolves open question items | — |
| `comment.created`, `data.mentions` | `mentioned` / `commented` | mentioned users / assignee and creator |
| `task.changed`, `data.taskState` completed / failed | `task_completed` / `task_failed` | assignee, or creator |
| `task.changed`, `data.note === "awaiting_approval"` | `needs_input` (approval, with task id) | assignee, or creator |
| `task.changed` for a task id (other changes) | resolves that task's open `needs_input` items | — |

Never for a person's own action; an agent's action does reach its owner.
Assignment recipients come from the event's diff rather than the issue's
current row, so delayed processing still notifies the originally assigned
person. `needs_input` items store `taskId` and `requestKind` (`question` or
`approval`), so answering a question or approving one task only resolves its
own notice and never clears another task's pending approval. Each inserted
recipient also gets an `inbox.changed` event.

## Webhooks

Every event but `inbox.changed` (private) is queued for each active webhook
whose `events` include it (or are empty) and whose project matches (or is
null). The body is the `BordEvent` JSON. Headers: `x-bord-event`,
`x-bord-delivery` (stable across retries), `x-bord-attempt`, and
`x-bord-signature-256: sha256=<hex HMAC-SHA256(secret, raw body)>`. A 2xx
delivers it; anything else retries after 1m, 5m, 30m, 2h, 12h, then
`failed`. Each attempt's status/error is on the `bord.webhook_deliveries` row.
Due selection and attempt times use PostgreSQL's clock so hosts with skewed
clocks agree.

## Lease expiry

The api owns task writes and records their events and derived issue state
synchronously. The worker's `reconcile` pass calls `expireLeases(db)` from the
api's task service, which releases lapsed claims through the same native path
and returns how many expired. A lapsed claim is still claimable immediately
even while the worker is down.

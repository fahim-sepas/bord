# bord worker

Background passes over bord's event log and board's feed. `pnpm dev` starts it
beside the api and web; alone: `pnpm --filter @bord/worker dev`. Each pass is
idempotent and lives in `src/worker.ts`; `src/main.ts` only loops them.

| Pass | Every | What |
| --- | --- | --- |
| `processEvents` | 0.5s | `bord.event_log` → inbox items (`inbox.ts`) and webhook deliveries (`webhooks.ts`) |
| `deliverWebhooks` | 1s | POST due deliveries, retry with backoff |
| `watchBoard` | long-poll | board's feed → `task.changed` + derived state for task changes made on board directly |
| `reconcile` | start, 60s | lapsed leases (see below) |

It imports the api's board setup and `services/{derived-state,tasks}.ts`
directly (relative paths) and runs its own board instance on the same database.
On board it acts as board's own code (`board:client`), for reads and the
derived-state notes only.

## Event log consumers

One cursor per consumer in `bord.worker_cursors` (`inbox`, `webhooks`, and
`board` for board's feed). Each event is handled and its cursor moved in one
transaction, so it's handled once. On its very first run a consumer starts at
the head (no replay of history). Event ids come from a sequence at insert, so
a later id can be visible before an earlier one commits: a gap younger than
10s stops the pass until it fills (or proves to be a rollback).

## Inbox

| Event | Item | To |
| --- | --- | --- |
| `issue.created` with an assignee | `assigned` | assignee |
| `issue.updated`, `data.changes.assigneeUserId` | `assigned` | the new assignee |
| `issue.updated`, `data.changes.state` | `state_changed` | assignee and creator |
| `issue.updated`, `data.changes.needsInput` → true | `needs_input` | assignee, or creator |
| `comment.created`, `data.mentions` | `mentioned` / `commented` | mentioned users / assignee and creator |
| `task.changed`, `data.taskState` completed / failed | `task_completed` / `task_failed` | assignee, or creator |

Never for a person's own action; an agent's action does reach its owner. Each
recipient also gets an `inbox.changed` event.

## Webhooks

Every event but `inbox.changed` (private) is queued for each active webhook
whose `events` include it (or are empty) and whose project matches (or is
null). The body is the `BordEvent` JSON. Headers: `x-bord-event`,
`x-bord-delivery` (stable across retries), `x-bord-attempt`, and
`x-bord-signature-256: sha256=<hex HMAC-SHA256(secret, raw body)>`. A 2xx
delivers it; anything else retries after 1m, 5m, 30m, 2h, 12h, then
`failed`. Each attempt's status/error is on the `bord.webhook_deliveries` row.

## Derived state: where it runs

The api applies it synchronously after each task operation it proxies
(deterministic: the response already reflects it). The worker covers what the
api never sees: task changes made on board directly (`/api/board`, `vb`) and
board's own events. The api records the task's board version on every
`task.changed`; the worker skips board events at or below it, and waits 2s
before acting on an event so the api's transaction has landed. If the api's
database write fails after board accepted the change, the worker picks it up.

## Board timers after a restart

Without a scheduler, board's timers live in the process that armed them.

- **Scheduled messages**: board re-arms pending sends itself on an instance's
  first call. The api's board does so on its first request; the worker's board
  instance does on the worker's first feed read. Two instances arming one send
  is safe: board sends each once.
- **Lease expiry**: board does not re-arm lease timers. A lapsed claim is still
  claimable (each claim checks the clock) and board writes `task.expired` with
  the next claim; until then the task reads `claimed` on board. bord's Task view
  shows it `ready`, and the worker's sweep appends one `task.changed`
  (`boardEvent: "lease.lapsed"`) per lapsed claim. Board has no API to append
  `task.expired` from outside.
- **Watcher / sync retries**: bord registers none.

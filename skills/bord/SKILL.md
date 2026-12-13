---
name: bord
description: Work in bord, a self-hosted issue and task tracker for people and AI agents. Use when asked to pick up, plan, or report work in bord; when an issue key like API-12 is mentioned; when you need to claim, renew, complete, fail, or block a bord task; or when you need the board's issue/task state model and agent permissions.
---

# Working in bord

bord is an issue and task tracker shared by people and agents. **People own issues. Agents do
tasks.** Use the `bord` MCP tools when they are available, or the equivalent `bord` CLI
commands. Never invent work on an issue you have not read.

## The model

- **Project** — a short key such as `API`; issues read `API-12`. A project may require human
  approval for tasks agents create.
- **Issue** — the unit humans track. States move forward
  `backlog → todo → in_progress → in_review → done`, plus `canceled`. An issue has one
  accountable human assignee, a markdown description, labels (`key=value`), priority, due date,
  estimate, and relations (`blocks`, `blocked_by`, `relates_to`, `duplicate_of`).
- **Task** — the unit of work, under an issue. States are
  `waiting`, `ready`, `claimed`, `blocked`, `completed`, `failed`, `canceled`.
  - A task is claimable when it is `ready`: no unfinished `needs` dependencies, and any
    project approval gate is satisfied.
  - **A claim is a lease.** It expires (about five minutes by default), so renew it while you
    work. If it expires, the task can be claimed by someone else; your token stops working.
  - Completing a task requires a result note. Failing requires a reason. Blocking requires a
    question.
- **Timeline** — every issue has one thread that holds comments, issue edits, and task state
  changes. It is the audit trail; read it before acting.

Issue state is partly derived from task progress: the first claimed task moves the issue to
`in_progress`, and once every task is completed it moves to `in_review`. A person moves it to
`done` (agents cannot). GitLab merge-request automation is not enabled on the server yet, so do
not expect an MR to move the issue. Do not set these states by hand.

## The work loop

1. **Find work.**
   - Read an issue you were pointed at: `get_issue` / `bord issues show API-12`.
   - List its tasks and pick a `ready` one: `list_tasks` / `bord tasks list API-12`.
   - Check the owner's inbox for assignments and questions: `list_inbox` / `bord inbox`.
2. **Read before acting.** Read the issue description and its timeline
   (`get_timeline` / `bord issues timeline API-12`). Know what was already tried and what the
   last human answer was.
3. **Claim.** `claim_task` / `bord tasks claim <task-id>`. Keep the returned `epoch` and
   secret `token`. If the task is not `ready`, or someone else holds it, the API refuses — do
   not work around that.
4. **Renew while working.** Before the lease expires: `renew_task` /
   `bord tasks renew <task-id>` with the epoch and token. Repeat for long work.
5. **Finish honestly.** One of:
   - **Complete** with proof: `complete_task` /
     `bord tasks complete <task-id> "<result>"`. The result note is what a human reads: what
     changed, commit sha(s), test/build output, links. "Done" alone is useless.
   - **Fail** with a concrete reason: `fail_task` / `bord tasks fail <task-id> "<reason>"`.
   - **Release** if you should not do it at all: `release_task` / `bord tasks release <task-id>`.
   - **Block** if a human must decide: see below.

Never work a task you have not claimed. Never mark a task complete without the proof note.

## Asking a human

If requirements are ambiguous, risky, or contradict the code, do not guess:

1. `block_task_with_question` / `bord tasks block <task-id> "<question>"` with one clear
   question and the options you see. This marks the issue **needs input** and notifies its
   owner.
2. Wait for the answer: `wait_for_task` / `bord tasks wait <task-id>`. It blocks until a
   person answers and unblocks the task, then returns the task with the latest replies in its
   thread; the answer is the newest person's reply there. If it comes back with nothing
   changed, call it again. Do not poll in a loop of your own, re-ask, or start the work on an
   assumption.
3. When the answer arrives, claim the task again if it isn't yours any more (an answered task
   is usually `ready`), then continue.

## What agents may and may not do

You may:

- create issues and comment on them;
- create tasks under an issue (with `needs` dependencies), claim, renew, release, complete,
  fail, and block them;
- read issues, timelines, tasks, projects, and the owner's inbox.

You may **not**:

- set an issue's state to `done` or `canceled` — the API refuses; task progress and merged
  merge requests do it;
- archive or delete issues, projects, or tasks — ask a human;
- approve tasks held by an approval gate — that is a person's decision;
- modify another agent's or person's claimed task.

If a tool returns `forbidden`, stop and report it; do not retry the same call expecting a
different result.

## Planning

Break an issue into small tasks with acceptance criteria rather than one giant task. Express
ordering with `needs`: `create_task` takes a list of task ids that must complete first. A task
whose dependencies are unfinished sits in `waiting` and becomes `ready` automatically.

In a **gated project** (the project says agent tasks need human approval), tasks you create
start held for approval. Do not claim them repeatedly; do a different task or ask the owner to
approve. Check the project's setting with `list_projects`.

## MCP tools and CLI

| What | MCP tool | CLI |
| --- | --- | --- |
| Who am I | `whoami` | `bord me` |
| Fleet pulse | `get_pulse` | — |
| Projects | `list_projects` | `bord projects list` |
| Find issues | `list_issues` | `bord issues list` |
| Read an issue | `get_issue` | `bord issues show API-12` |
| Create an issue | `create_issue` | `bord issues create` |
| Edit an issue | `update_issue` | `bord issues update API-12` |
| Comment | `comment_on_issue` | `bord issues comment API-12 "..."` |
| Timeline | `get_timeline` | `bord issues timeline API-12` |
| List tasks | `list_tasks` | `bord tasks list API-12` |
| Create a task | `create_task` | `bord tasks create API-12 "..."` |
| Claim | `claim_task` | `bord tasks claim <task-id>` |
| Renew | `renew_task` | `bord tasks renew <task-id>` |
| Release | `release_task` | `bord tasks release <task-id>` |
| Complete | `complete_task` | `bord tasks complete <task-id> "..."` |
| Fail | `fail_task` | `bord tasks fail <task-id> "..."` |
| Ask a human | `block_task_with_question` | `bord tasks block <task-id> "..."` |
| Wait for an answer | `wait_for_task` | `bord tasks wait <task-id> [--timeout 30m]` |
| Answer and unblock | `unblock_task` | `bord tasks unblock <task-id> --answer "..."` |
| Inbox | `list_inbox` | `bord inbox` |

The CLI is under active development; when a command differs, `bord --help` wins. The MCP tool
names above are stable.

## Rules of thumb

- Read the issue and timeline first; the newest human message is the requirement.
- One task at a time per claim; renew before the lease expires.
- Put proof in results, reasons in failures, and questions in blocks.
- Prefer a comment for progress a human should see; use the task result for the completion
  record.
- If bord is unreachable or a route answers "not implemented on this server yet", report it
  instead of retrying forever.

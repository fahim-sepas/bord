"use client"

import type { Issue, Task } from "@bord/contracts"
import { QuestionIcon } from "@phosphor-icons/react"
import * as React from "react"

import { ActorName } from "@/components/common/actor"
import { Continuation } from "@/components/common/continuation"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { api } from "@/lib/api"
import { continuationOf } from "@/lib/pagination"
import { useTasks } from "@/lib/queries"

import { firstLine, useTaskRunner, type TaskRunner } from "./tasks-panel"

function NeedsInputCallout({ issue }: { issue: Issue }) {
  const tasksQuery = useTasks(issue.key)
  const tasksPage = continuationOf(tasksQuery)
  const runner = useTaskRunner(issue.key)

  if (tasksQuery.isLoading) return null

  if (tasksQuery.isError && !tasksQuery.data) {
    return issue.needsInput ? (
      <div
        role="status"
        className="flex items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
      >
        <QuestionIcon className="size-3.5 shrink-0" aria-hidden />
        An agent is waiting for input on this issue.
      </div>
    ) : null
  }

  const tasks = tasksQuery.data ?? []
  const blocked = tasks.filter(
    (task) => task.state === "blocked" && !task.awaitingApproval
  )

  if (blocked.length === 0) {
    // The issue knows a question exists even if the task holding it has not
    // been loaded yet; keep the continuation visible instead of hiding it.
    if (!issue.needsInput || !tasksPage.hasNextPage) return null
    return (
      <div className="flex flex-col gap-1.5">
        <p className="text-xs text-muted-foreground">
          The waiting task isn&apos;t loaded yet.
        </p>
        <Continuation
          query={tasksQuery}
          label="tasks"
          loadedCount={tasks.length}
          compact
          className="justify-start"
        />
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-2">
      {blocked.map((task) => (
        <BlockedCallout key={task.id} task={task} runner={runner} />
      ))}
      <Continuation
        query={tasksQuery}
        label="tasks"
        loadedCount={tasks.length}
        compact
      />
    </div>
  )
}

function BlockedCallout({ task, runner }: { task: Task; runner: TaskRunner }) {
  const [answer, setAnswer] = React.useState("")
  const answerId = React.useId()
  const busy = runner.busyId === task.id
  const asker = task.lastActor ?? task.claim?.claimedBy ?? task.createdBy
  const canReply = answer.trim().length > 0 && !busy

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    const value = answer.trim()
    if (!value || busy) return
    const ok = await runner.run(
      task.id,
      () => api.tasks.unblock(task.id, { answer: value }),
      "Answer sent"
    )
    if (ok) setAnswer("")
  }

  return (
    <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3">
      <div className="flex items-start gap-2">
        <QuestionIcon
          className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400"
          aria-hidden
        />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">
            <ActorName actor={asker} fallback="Someone" /> needs your input
          </p>
          <p className="mt-1 text-sm whitespace-pre-wrap text-amber-950 dark:text-amber-50">
            {task.blocked?.reason}
          </p>
          <p className="mt-1 line-clamp-1 text-xs text-muted-foreground">
            {firstLine(task.text)}
          </p>
          <form onSubmit={submit} className="mt-3 flex flex-col gap-1.5">
            <Label htmlFor={answerId} className="text-[0.6875rem]">
              Your answer
            </Label>
            <Textarea
              id={answerId}
              value={answer}
              disabled={busy}
              maxLength={10_000}
              placeholder="Answer the question so work can continue…"
              className="min-h-14 bg-background/70 text-sm md:text-xs/relaxed"
              onChange={(event) => setAnswer(event.target.value)}
            />
            <div className="flex justify-end">
              <Button type="submit" size="sm" disabled={!canReply}>
                {busy ? <Spinner className="size-3.5" /> : null}
                Reply &amp; unblock
              </Button>
            </div>
          </form>
        </div>
      </div>
    </div>
  )
}

export { NeedsInputCallout }

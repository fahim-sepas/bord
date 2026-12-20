"use client"

import type { UpdateIssue } from "@bord/contracts"
import {
  ArrowSquareOutIcon,
  CopyIcon,
  XIcon,
} from "@phosphor-icons/react"
import Link from "next/link"
import * as React from "react"

import { Markdown } from "@/components/common/markdown"
import { QueryError } from "@/components/common/not-available"
import { CommentComposer } from "@/components/issue/comment-composer"
import { IssueTimeline } from "@/components/issue/issue-timeline"
import { NeedsInputCallout } from "@/components/issue/needs-input-callout"
import {
  AssigneePicker,
  DueDatePicker,
  EstimatePicker,
  LabelsPicker,
  PriorityPicker,
  ProjectMark,
  StatePicker,
} from "@/components/issue/pickers"
import { TasksPanel } from "@/components/issue/tasks-panel"
import { AwaitingApprovalBadge, NeedsInputBadge } from "@/components/issues/issue-row"
import { Button } from "@/components/ui/button"
import {
  Drawer,
  DrawerBackdrop,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
} from "@/components/ui/drawer"
import { Skeleton } from "@/components/ui/skeleton"
import { toast } from "@/components/ui/toast"
import { buildAgentBrief } from "@/lib/agent-brief"
import { errorMessage } from "@/lib/api"
import { copyText } from "@/lib/clipboard"
import {
  useCreateComment,
  useIssue,
  useKnownLabels,
  useTasks,
  useTimeline,
  useUpdateIssue,
  useUserMap,
  useUsers,
} from "@/lib/queries"

export function IssuePeekDrawer({
  issueKey,
  onClose,
}: {
  issueKey: string | null
  onClose: () => void
}) {
  return (
    <Drawer
      side="right"
      open={issueKey !== null}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DrawerBackdrop />
      <DrawerContent initialFocus="content" className="w-full max-w-2xl">
        <DrawerTitle className="sr-only">
          {issueKey ? `Issue ${issueKey}` : "Issue details"}
        </DrawerTitle>
        <DrawerDescription className="sr-only">
          Quick peek and inline triage
        </DrawerDescription>
        {issueKey ? <PeekBody key={issueKey} issueKey={issueKey} /> : null}
      </DrawerContent>
    </Drawer>
  )
}

function PeekBody({ issueKey }: { issueKey: string }) {
  const issueQuery = useIssue(issueKey)
  const tasksQuery = useTasks(issueKey)
  const timelineQuery = useTimeline(issueKey)
  const { data: users = [] } = useUsers()
  const userMap = useUserMap()
  const knownLabels = useKnownLabels()
  const update = useUpdateIssue()
  const comment = useCreateComment(issueKey)

  const issue = issueQuery.data
  const save = React.useCallback(
    (patch: UpdateIssue) => {
      if (!issue) return
      update.mutate(
        { issue, patch },
        {
          onError: (error) =>
            toast.error(`Couldn't update ${issue.key}`, { description: errorMessage(error) }),
        }
      )
    },
    [issue, update]
  )

  async function copyBrief() {
    if (!issue || tasksQuery.data === undefined) return
    const loadedTasks = tasksQuery.data
    const copied = await copyText(buildAgentBrief(issue, loadedTasks))
    if (copied) {
      toast.success(`Copied agent brief for ${issue.key}`, {
        description: tasksQuery.hasNextPage
          ? `Includes only the ${loadedTasks.length} loaded tasks.`
          : undefined,
      })
    } else toast.error("Couldn't copy to the clipboard")
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-3">
        {issue ? (
          <>
            <ProjectMark projectKey={issue.projectKey} />
            <span className="font-mono text-xs font-semibold">{issue.key}</span>
            {issue.needsInput ? <NeedsInputBadge /> : null}
            {issue.taskCounts?.awaitingApproval ? (
              <AwaitingApprovalBadge count={issue.taskCounts.awaitingApproval} />
            ) : null}
          </>
        ) : (
          <span className="font-mono text-xs font-semibold">{issueKey}</span>
        )}
        <div className="ml-auto flex items-center gap-1">
          {issue ? (
            <Button
              variant="ghost"
              size="xs"
              disabled={tasksQuery.data === undefined}
              title={
                tasksQuery.data === undefined
                  ? "Loading tasks…"
                  : tasksQuery.hasNextPage
                    ? `Copies the ${tasksQuery.data.length} loaded tasks`
                    : undefined
              }
              onClick={() => void copyBrief()}
            >
              <CopyIcon />
              Agent brief
            </Button>
          ) : null}
          <Button variant="outline" size="xs" render={<Link href={`/issues/${issueKey}`} />}>
            <ArrowSquareOutIcon />
            Full page
          </Button>
          <DrawerClose
            render={<Button variant="ghost" size="icon-sm" aria-label="Close issue peek" />}
          >
            <XIcon />
          </DrawerClose>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 py-4">
        {issueQuery.isPending ? (
          <div className="space-y-3" aria-busy>
            <Skeleton className="h-6 w-2/3" />
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-20 w-full" />
          </div>
        ) : issueQuery.isError ? (
          <QueryError error={issueQuery.error} what={`Issue ${issueKey}`} />
        ) : issue ? (
          <>
            <div className="flex flex-col gap-3">
              <h2 className="text-base leading-snug font-semibold">{issue.title}</h2>
              <div className="flex flex-wrap gap-1.5">
                <StatePicker value={issue.state} onChange={(state) => save({ state })} />
                <PriorityPicker value={issue.priority} onChange={(priority) => save({ priority })} />
                <AssigneePicker
                  value={issue.assigneeUserId}
                  users={users}
                  onChange={(assigneeUserId) => save({ assigneeUserId })}
                />
                <EstimatePicker value={issue.estimate} onChange={(estimate) => save({ estimate })} />
                <DueDatePicker
                  value={issue.dueDate}
                  state={issue.state}
                  onChange={(dueDate) => save({ dueDate })}
                />
                <LabelsPicker
                  value={issue.labels}
                  known={knownLabels}
                  onChange={(labels) => save({ labels })}
                />
              </div>
              {issue.description.trim() ? (
                <div className="rounded-lg border bg-muted/20 p-3">
                  <Markdown className="text-xs">{issue.description}</Markdown>
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">No description.</p>
              )}
            </div>

            <NeedsInputCallout issue={issue} />
            <TasksPanel issue={issue} />

            <section className="flex flex-col gap-3 border-t pt-4">
              <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                Timeline
              </h3>
              {timelineQuery.isPending ? (
                <Skeleton className="h-14 w-full" />
              ) : timelineQuery.data ? (
                <>
                  <IssueTimeline entries={timelineQuery.data.slice(-8)} users={userMap} />
                  {timelineQuery.data.length > 8 ? (
                    <p className="text-[0.6875rem] text-muted-foreground">
                      Showing latest 8 of {timelineQuery.data.length}
                      {timelineQuery.hasNextPage ? "+" : ""} loaded events.{" "}
                      <Link
                        href={`/issues/${issueKey}`}
                        className="underline underline-offset-2 hover:text-foreground"
                      >
                        Open the full timeline
                      </Link>
                    </p>
                  ) : null}
                </>
              ) : null}
              <CommentComposer
                users={users}
                pending={comment.isPending}
                onSubmit={(body) =>
                  comment.mutateAsync(body).catch((error) => {
                    toast.error("Couldn't post comment", { description: errorMessage(error) })
                    throw error
                  })
                }
              />
            </section>
          </>
        ) : null}
      </div>
    </div>
  )
}

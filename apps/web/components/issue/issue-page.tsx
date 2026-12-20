"use client"

import type { Issue, TimelineEntry, UpdateIssue } from "@bord/contracts"
import {
  ArchiveIcon,
  ArrowCounterClockwiseIcon,
  CopyIcon,
  DotsThreeIcon,
  LinkSimpleIcon,
  PencilSimpleIcon,
} from "@phosphor-icons/react"
import Link from "next/link"
import * as React from "react"

import { ActorAvatar, ActorName } from "@/components/common/actor"
import { Continuation } from "@/components/common/continuation"
import { LabelChip } from "@/components/common/label-chip"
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
import { Relations } from "@/components/issue/relations"
import { TasksPanel } from "@/components/issue/tasks-panel"
import { AwaitingApprovalBadge, NeedsInputBadge } from "@/components/issues/issue-row"
import { useAnnounceProject } from "@/components/shell/app-commands"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Skeleton } from "@/components/ui/skeleton"
import { Textarea } from "@/components/ui/textarea"
import { toast } from "@/components/ui/toast"
import { buildAgentBrief } from "@/lib/agent-brief"
import { errorMessage, isNotImplemented } from "@/lib/api"
import { copyText } from "@/lib/clipboard"
import { fullDateTime, timeAgo } from "@/lib/format"
import {
  useArchiveIssue,
  useCreateComment,
  useIssue,
  useKnownLabels,
  useProjects,
  useTasks,
  useTimeline,
  useUpdateIssue,
  useUserMap,
  useUsers,
} from "@/lib/queries"

export function IssuePage({ issueKey }: { issueKey: string }) {
  const query = useIssue(issueKey)
  useAnnounceProject(query.data?.projectId)

  if (query.isPending) return <IssueSkeleton />
  if (query.isError) {
    return (
      <div className="mx-auto w-full max-w-3xl p-6">
        <QueryError error={query.error} what={`Issue ${issueKey}`} />
      </div>
    )
  }
  return <IssueDetail issue={query.data} />
}

function IssueDetail({ issue }: { issue: Issue }) {
  const update = useUpdateIssue()
  const save = React.useCallback(
    (patch: UpdateIssue) =>
      update.mutateAsync({ issue, patch }).catch((error) => {
        toast.error(`Couldn't update ${issue.key}`, { description: errorMessage(error) })
        throw error
      }),
    [issue, update]
  )

  return (
    <div className="flex min-h-0 flex-1">
      <div className="min-w-0 flex-1 overflow-y-auto">
        <article className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-5 md:px-8 md:py-8">
          <IssueHeader issue={issue} />
          {issue.archivedAt ? <ArchivedBanner issue={issue} /> : null}
          <div className="flex flex-col gap-3">
            <EditableTitle issue={issue} onSave={(title) => save({ title })} />
            <div className="lg:hidden">
              <PropertyChips issue={issue} onSave={save} />
            </div>
            <EditableDescription issue={issue} onSave={(description) => save({ description })} />
          </div>
          <NeedsInputCallout issue={issue} />
          <TasksPanel issue={issue} />
          <Activity issue={issue} />
        </article>
      </div>
      <aside
        aria-label="Issue properties"
        className="hidden w-72 shrink-0 overflow-y-auto border-l bg-muted/20 px-4 py-5 lg:block"
      >
        <PropertiesPanel issue={issue} onSave={save} />
      </aside>
    </div>
  )
}

function IssueHeader({ issue }: { issue: Issue }) {
  const { data: projects = [] } = useProjects()
  const tasks = useTasks(issue.key)
  const project = projects.find((p) => p.id === issue.projectId)
  const archive = useArchiveIssue()

  const copyAgentBrief = () => {
    if (tasks.data === undefined) return
    const loadedTasks = tasks.data
    void copyText(buildAgentBrief(issue, loadedTasks)).then((copied) => {
      if (copied) {
        toast.success(`Copied agent brief for ${issue.key}`, {
          description: tasks.hasNextPage
            ? `Includes only the ${loadedTasks.length} loaded tasks.`
            : undefined,
        })
      } else toast.error("Couldn't copy to the clipboard")
    })
  }

  return (
    <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-xs text-muted-foreground">
      <Link
        href={`/projects/${issue.projectKey}`}
        className="flex items-center gap-1.5 rounded-sm hover:text-foreground"
      >
        <ProjectMark projectKey={issue.projectKey} />
        {project?.name ?? issue.projectKey}
      </Link>
      <span aria-hidden>/</span>
      <span aria-current="page" className="font-mono text-foreground">
        {issue.key}
      </span>
      {issue.needsInput ? <NeedsInputBadge className="ml-1" /> : null}
      {issue.taskCounts?.awaitingApproval ? (
        <AwaitingApprovalBadge
          count={issue.taskCounts.awaitingApproval}
          className="ml-1"
        />
      ) : null}
      <Button
        variant="ghost"
        size="xs"
        className="ml-auto text-muted-foreground hover:text-foreground"
        disabled={tasks.data === undefined}
        title={
          tasks.data === undefined
            ? "Loading tasks…"
            : tasks.hasNextPage
              ? `Copies only the ${tasks.data.length} loaded tasks`
              : undefined
        }
        onClick={copyAgentBrief}
      >
        <CopyIcon />
        <span className="hidden sm:inline">Copy agent brief</span>
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={<Button variant="ghost" size="icon-sm" aria-label="Issue actions" />}
        >
          <DotsThreeIcon weight="bold" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
          <DropdownMenuItem disabled={tasks.data === undefined} onSelect={copyAgentBrief}>
            <CopyIcon />
            Copy agent brief
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => {
              void copyText(`${window.location.origin}/issues/${issue.key}`).then(
                (copied) => {
                  if (copied) toast.success("Link copied")
                  else toast.error("Couldn't copy to the clipboard")
                }
              )
            }}
          >
            <LinkSimpleIcon />
            Copy link
          </DropdownMenuItem>
          <DropdownMenuItem
            data-agent-confirm={issue.archivedAt ? `Restores ${issue.key}` : `Archives ${issue.key}`}
            onSelect={() =>
              archive.mutate(
                { issue, archived: !issue.archivedAt },
                {
                  onSuccess: () => toast.success(issue.archivedAt ? "Issue restored" : "Issue archived"),
                  onError: (e) => toast.error(errorMessage(e)),
                }
              )
            }
          >
            {issue.archivedAt ? <ArrowCounterClockwiseIcon /> : <ArchiveIcon />}
            {issue.archivedAt ? "Restore" : "Archive"}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </nav>
  )
}

function ArchivedBanner({ issue }: { issue: Issue }) {
  const archive = useArchiveIssue()
  return (
    <div role="status" className="flex items-center gap-2 rounded-lg border border-dashed px-3 py-2 text-xs text-muted-foreground">
      <ArchiveIcon className="size-3.5" aria-hidden />
      Archived {issue.archivedAt ? timeAgo(issue.archivedAt) : ""}. It&apos;s hidden from lists.
      <Button
        variant="outline"
        size="sm"
        className="ml-auto"
        onClick={() =>
          archive.mutate({ issue, archived: false }, { onError: (e) => toast.error(errorMessage(e)) })
        }
      >
        Restore
      </Button>
    </div>
  )
}

function EditableTitle({ issue, onSave }: { issue: Issue; onSave: (title: string) => Promise<unknown> }) {
  const [editing, setEditing] = React.useState(false)
  const [draft, setDraft] = React.useState(issue.title)

  if (!editing) {
    return (
      <h1 className="group/title text-xl leading-snug font-semibold tracking-tight">
        <button
          type="button"
          onClick={() => {
            setDraft(issue.title)
            setEditing(true)
          }}
          className="-mx-1 rounded-md px-1 text-left outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/30"
          aria-label={`Title: ${issue.title}. Edit`}
        >
          {issue.title}
        </button>
      </h1>
    )
  }

  const commit = () => {
    const title = draft.trim()
    setEditing(false)
    if (title && title !== issue.title) void onSave(title).catch(() => {})
  }
  return (
    <Textarea
      autoFocus
      rows={1}
      value={draft}
      maxLength={300}
      aria-label="Title"
      onChange={(e) => setDraft(e.target.value.replace(/\n/g, ""))}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault()
          commit()
        } else if (e.key === "Escape") {
          e.preventDefault()
          setEditing(false)
        }
      }}
      className="min-h-0 px-1 text-xl font-semibold tracking-tight md:text-xl"
    />
  )
}

function EditableDescription({
  issue,
  onSave,
}: {
  issue: Issue
  onSave: (description: string) => Promise<unknown>
}) {
  const [editing, setEditing] = React.useState(false)
  const [draft, setDraft] = React.useState(issue.description)
  const [saving, setSaving] = React.useState(false)

  if (editing) {
    return (
      <form
        className="flex flex-col gap-2"
        onSubmit={async (e) => {
          e.preventDefault()
          setSaving(true)
          try {
            await onSave(draft)
            setEditing(false)
          } catch {
            // toasted by onSave; keep editing
          } finally {
            setSaving(false)
          }
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") setEditing(false)
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) e.currentTarget.requestSubmit()
        }}
      >
        <Textarea
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          aria-label="Description (markdown)"
          className="min-h-40 font-mono text-xs"
        />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(false)}>
            Cancel
          </Button>
          <Button type="submit" size="sm" disabled={saving}>
            {saving ? "Saving…" : "Save"}
          </Button>
        </div>
      </form>
    )
  }

  return (
    <div className="group/desc relative">
      {issue.description.trim() ? (
        <Markdown>{issue.description}</Markdown>
      ) : (
        <p className="text-sm text-muted-foreground">No description.</p>
      )}
      <Button
        variant="ghost"
        size="sm"
        className="mt-1 -ml-2 text-muted-foreground"
        onClick={() => {
          setDraft(issue.description)
          setEditing(true)
        }}
      >
        <PencilSimpleIcon />
        {issue.description.trim() ? "Edit description" : "Add description"}
      </Button>
    </div>
  )
}

function useProperties(issue: Issue, onSave: (patch: UpdateIssue) => Promise<unknown>) {
  const { data: users = [] } = useUsers()
  const known = useKnownLabels()
  const save = (patch: UpdateIssue) => void onSave(patch).catch(() => {})
  return { users, known, save }
}

function PropertyChips({ issue, onSave }: { issue: Issue; onSave: (patch: UpdateIssue) => Promise<unknown> }) {
  const { users, known, save } = useProperties(issue, onSave)
  return (
    <div className="flex flex-wrap gap-1.5">
      <StatePicker value={issue.state} onChange={(state) => save({ state })} />
      <PriorityPicker value={issue.priority} onChange={(priority) => save({ priority })} />
      <AssigneePicker value={issue.assigneeUserId} users={users} onChange={(assigneeUserId) => save({ assigneeUserId })} />
      <EstimatePicker value={issue.estimate} onChange={(estimate) => save({ estimate })} />
      <DueDatePicker value={issue.dueDate} state={issue.state} onChange={(dueDate) => save({ dueDate })} />
      <LabelsPicker value={issue.labels} known={known} onChange={(labels) => save({ labels })} />
    </div>
  )
}

function Property({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[5.5rem_1fr] items-center gap-2">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  )
}

function PropertiesPanel({ issue, onSave }: { issue: Issue; onSave: (patch: UpdateIssue) => Promise<unknown> }) {
  const { users, known, save } = useProperties(issue, onSave)
  const pickerClass = "w-full"
  return (
    <div className="flex flex-col gap-6">
      <dl className="flex flex-col gap-1.5">
        <Property label="State">
          <StatePicker look="ghost" className={pickerClass} value={issue.state} onChange={(state) => save({ state })} />
        </Property>
        <Property label="Priority">
          <PriorityPicker look="ghost" className={pickerClass} value={issue.priority} onChange={(priority) => save({ priority })} />
        </Property>
        <Property label="Assignee">
          <AssigneePicker
            look="ghost"
            className={pickerClass}
            value={issue.assigneeUserId}
            users={users}
            onChange={(assigneeUserId) => save({ assigneeUserId })}
          />
        </Property>
        <Property label="Estimate">
          <EstimatePicker look="ghost" className={pickerClass} value={issue.estimate} onChange={(estimate) => save({ estimate })} />
        </Property>
        <Property label="Due date">
          <DueDatePicker
            look="ghost"
            className={pickerClass}
            value={issue.dueDate}
            state={issue.state}
            onChange={(dueDate) => save({ dueDate })}
          />
        </Property>
        <Property label="Labels">
          <LabelsPicker look="ghost" className={pickerClass} value={issue.labels} known={known} onChange={(labels) => save({ labels })} />
        </Property>
      </dl>
      {issue.labels.length ? (
        <ul className="-mt-4 flex flex-wrap gap-1" aria-label="Labels">
          {issue.labels.map((label) => (
            <li key={label}>
              <LabelChip label={label} />
            </li>
          ))}
        </ul>
      ) : null}
      <section aria-labelledby="relations-heading" className="flex flex-col gap-2">
        <h2 id="relations-heading" className="text-[0.6875rem] font-semibold tracking-wide text-muted-foreground uppercase">
          Relations
        </h2>
        <Relations issue={issue} />
      </section>
      <section className="flex flex-col gap-1.5 border-t pt-4 text-xs text-muted-foreground">
        <p className="flex flex-wrap items-center gap-1.5">
          <ActorAvatar actor={issue.createdBy} size="xs" />
          <ActorName actor={issue.createdBy} className="text-foreground" />
          <span>opened this</span>
          <time dateTime={issue.createdAt} title={fullDateTime(issue.createdAt)}>
            {timeAgo(issue.createdAt)}
          </time>
        </p>
        <p>
          Updated{" "}
          <time dateTime={issue.updatedAt} title={fullDateTime(issue.updatedAt)}>
            {timeAgo(issue.updatedAt)}
          </time>
        </p>
      </section>
    </div>
  )
}

function Activity({ issue }: { issue: Issue }) {
  const timeline = useTimeline(issue.key)
  const users = useUserMap()
  const { data: userList = [] } = useUsers()
  const comment = useCreateComment(issue.key)

  // Until the timeline route ships, still show who opened the issue.
  const fallback: TimelineEntry[] = [
    { kind: "issue_created", id: `created-${issue.id}`, at: issue.createdAt, actor: issue.createdBy },
  ]
  const entries = timeline.data ?? (timeline.isError ? fallback : [])

  return (
    <section aria-labelledby="activity-heading" className="flex flex-col gap-4">
      <div className="flex items-center gap-2 border-b pb-2">
        <h2 id="activity-heading" className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          Activity
        </h2>
      </div>
      {timeline.isPending ? (
        <div className="flex flex-col gap-3" aria-busy aria-label="Loading activity">
          {["a", "b", "c"].map((k) => (
            <div key={k} className="flex items-center gap-3">
              <Skeleton className="size-6 rounded-full" />
              <Skeleton className="h-3 w-2/3" />
            </div>
          ))}
        </div>
      ) : (
        <>
          <Continuation
            query={timeline}
            label="activity"
            loadedCount={timeline.data?.length}
            direction="older"
            className="border-b pb-2"
          />
          <IssueTimeline entries={entries} users={users} />
          {timeline.isError && !timeline.data ? (
            <QueryError error={timeline.error} what="Full activity" compact />
          ) : null}
        </>
      )}
      <CommentComposer
        users={userList}
        pending={comment.isPending}
        onSubmit={(body) =>
          comment.mutateAsync(body).catch((error) => {
            toast.error("Couldn't post the comment", {
              description: isNotImplemented(error) ? "Comments aren't available on the server yet." : errorMessage(error),
            })
            throw error
          })
        }
      />
    </section>
  )
}

function IssueSkeleton() {
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 py-8 md:px-8" aria-busy aria-label="Loading issue">
      <Skeleton className="h-3 w-32" />
      <Skeleton className="h-6 w-2/3" />
      <Skeleton className="h-3 w-full" />
      <Skeleton className="h-3 w-5/6" />
      <Skeleton className="h-3 w-1/2" />
    </div>
  )
}

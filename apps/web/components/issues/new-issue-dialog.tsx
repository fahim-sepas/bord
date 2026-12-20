"use client"

import type { Estimate, IssueState, Priority } from "@bord/contracts"
import { useRouter } from "next/navigation"
import * as React from "react"

import {
  AssigneePicker,
  DueDatePicker,
  EstimatePicker,
  LabelsPicker,
  PriorityPicker,
  ProjectPicker,
  StatePicker,
} from "@/components/issue/pickers"
import type { NewIssueDefaults } from "@/components/shell/app-commands"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Kbd } from "@/components/ui/kbd"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { toast } from "@/components/ui/toast"
import { errorMessage } from "@/lib/api"
import { IdempotencyKeys } from "@/lib/idempotency"
import { useCreateIssue, useKnownLabels, useProjects, useUsers } from "@/lib/queries"

type Draft = {
  project: string | null
  title: string
  description: string
  state: IssueState
  priority: Priority
  assigneeUserId: string | null
  labels: string[]
  dueDate: string | null
  estimate: Estimate | null
}

function initialDraft(defaults: NewIssueDefaults | undefined, fallbackProject: string | null): Draft {
  return {
    project: defaults?.project ?? fallbackProject,
    title: "",
    description: defaults?.description ?? "",
    state: defaults?.state ?? "todo",
    priority: defaults?.priority ?? "none",
    assigneeUserId: defaults?.assigneeUserId ?? null,
    labels: defaults?.labels ?? [],
    dueDate: defaults?.dueDate ?? null,
    estimate: defaults?.estimate ?? null,
  }
}

export function NewIssueDialog({
  open,
  onOpenChange,
  defaults,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  defaults?: NewIssueDefaults
}) {
  const router = useRouter()
  const { data: projects = [] } = useProjects()
  const { data: users = [] } = useUsers()
  const knownLabels = useKnownLabels()
  const create = useCreateIssue()
  const [submissionKeys] = React.useState(() => new IdempotencyKeys())
  const [draft, setDraft] = React.useState<Draft>(() => initialDraft(defaults, null))
  const [createMore, setCreateMore] = React.useState(false)
  const titleRef = React.useRef<HTMLTextAreaElement>(null)

  const [seenOpen, setSeenOpen] = React.useState(open)
  if (open !== seenOpen) {
    setSeenOpen(open)
    if (open) setDraft(initialDraft(defaults, projects[0]?.id ?? null))
  } else if (open && !draft.project && projects[0]) {
    setDraft((d) => ({ ...d, project: projects[0].id }))
  }

  // New draft or explicit cancel: a later attempt is a new logical submission.
  React.useEffect(() => {
    submissionKeys.clear()
  }, [submissionKeys, open])

  const set = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setDraft((d) => ({ ...d, [key]: value }))

  const canSubmit = !!draft.project && draft.title.trim().length > 0 && !create.isPending

  async function submit() {
    if (!canSubmit || !draft.project) return
    const project = draft.project
    const body = {
      project,
      title: draft.title.trim(),
      description: draft.description,
      state: draft.state,
      priority: draft.priority,
      assigneeUserId: draft.assigneeUserId,
      labels: draft.labels,
      dueDate: draft.dueDate,
      estimate: draft.estimate,
    }
    const idempotencyKey = submissionKeys.key("createIssue", project, body)
    try {
      const issue = await create.mutateAsync({ body, idempotencyKey })
      submissionKeys.reset("createIssue", project)
      toast.success(`Created ${issue.key}`, {
        description: issue.title,
        action: { label: "Open", onAction: () => router.push(`/issues/${issue.key}`) },
      })
      if (createMore) {
        submissionKeys.clear()
        setDraft((d) => ({ ...d, title: "", description: "" }))
        titleRef.current?.focus()
      } else {
        onOpenChange(false)
      }
    } catch (error) {
      submissionKeys.fail(error, "createIssue", project)
      toast.error("Couldn't create the issue", { description: errorMessage(error) })
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-0 p-0 sm:max-w-2xl" showCloseButton initialFocus="[data-new-issue-title]">
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault()
              void submit()
            }
          }}
        >
          <DialogHeader className="flex-row items-center gap-2 px-4 pt-3 pb-1">
            <ProjectPicker
              look="ghost"
              value={draft.project}
              projects={projects}
              onChange={(id) => set("project", id)}
              className="-ml-1.5"
            />
            <span className="text-muted-foreground" aria-hidden>
              ›
            </span>
            <DialogTitle className="text-xs font-medium">New issue</DialogTitle>
            <DialogDescription className="sr-only">
              Create an issue. Title is required; everything else is optional.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-1 px-4 pb-2">
            <Textarea
              ref={titleRef}
              data-new-issue-title
              rows={1}
              value={draft.title}
              onChange={(e) => set("title", e.target.value.replace(/\n/g, ""))}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.metaKey && !e.ctrlKey) e.preventDefault()
              }}
              placeholder="Issue title"
              aria-label="Title"
              required
              maxLength={300}
              className="min-h-0 border-0 bg-transparent px-0 text-base font-medium shadow-none focus-visible:ring-0 md:text-base dark:bg-transparent"
            />
            <Textarea
              value={draft.description}
              onChange={(e) => set("description", e.target.value)}
              placeholder="Add a description… (markdown)"
              aria-label="Description"
              className="min-h-24 border-0 bg-transparent px-0 shadow-none focus-visible:ring-0 dark:bg-transparent"
            />
          </div>
          <div className="flex flex-wrap gap-1.5 px-4 pb-3">
            <StatePicker value={draft.state} onChange={(v) => set("state", v)} />
            <PriorityPicker value={draft.priority} onChange={(v) => set("priority", v)} />
            <AssigneePicker
              value={draft.assigneeUserId}
              users={users}
              onChange={(v) => set("assigneeUserId", v)}
            />
            <EstimatePicker value={draft.estimate} onChange={(v) => set("estimate", v)} />
            <LabelsPicker value={draft.labels} known={knownLabels} onChange={(v) => set("labels", v)} />
            <DueDatePicker value={draft.dueDate} onChange={(v) => set("dueDate", v)} />
          </div>
          <DialogFooter className="m-0 flex-row items-center justify-between rounded-b-xl border-t bg-muted/30 px-4 py-2.5 sm:justify-between">
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <Switch checked={createMore} onCheckedChange={setCreateMore} size="sm" />
              Create more
            </label>
            <Button type="submit" disabled={!canSubmit}>
              {create.isPending ? "Creating…" : "Create issue"}
              <Kbd className="bg-primary-foreground/15 text-primary-foreground">⌘↵</Kbd>
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

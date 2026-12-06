"use client"

import type { IssueState, Priority, Project, User } from "@bord/contracts"
import {
  FunnelSimpleIcon,
  MagnifyingGlassIcon,
  QuestionIcon,
  UserCircleDashedIcon,
  XIcon,
} from "@phosphor-icons/react"
import * as React from "react"

import { UserAvatar } from "@/components/common/actor"
import { LabelChip } from "@/components/common/label-chip"
import { PriorityIcon } from "@/components/common/priority-icon"
import { StateIcon } from "@/components/common/state-icon"
import { ProjectMark } from "@/components/issue/pickers"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import { countActiveFilters, type IssueFilter } from "@/lib/filters"
import { ISSUE_STATES, PRIORITIES, PRIORITY_LABEL, STATE_LABEL } from "@/lib/meta"

type ListKey = "project" | "state" | "assignee" | "priority" | "label"

function toggleIn<T extends string>(list: T[] | undefined, value: T, on: boolean): T[] | undefined {
  const next = on ? [...(list ?? []), value] : (list ?? []).filter((v) => v !== value)
  return next.length ? next : undefined
}

export function SearchInput({
  value,
  onChange,
}: {
  value: string
  onChange: (q: string) => void
}) {
  const [draft, setDraft] = React.useState(value)
  const [synced, setSynced] = React.useState(value)
  if (value !== synced) {
    setSynced(value)
    setDraft(value)
  }
  React.useEffect(() => {
    if (draft === value) return
    const timer = setTimeout(() => onChange(draft), 250)
    return () => clearTimeout(timer)
  }, [draft, value, onChange])

  return (
    <InputGroup className="h-7 w-40 sm:w-56">
      <InputGroupAddon>
        <MagnifyingGlassIcon className="size-3.5" />
      </InputGroupAddon>
      <InputGroupInput
        type="search"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && draft) {
            e.stopPropagation()
            setDraft("")
            onChange("")
          }
        }}
        placeholder="Search issues…"
        aria-label="Search issues"
        className="text-xs"
      />
    </InputGroup>
  )
}

/** The "Filter" menu: one submenu per dimension, multi-select within each. */
export function FilterMenu({
  filter,
  onChange,
  projects,
  users,
  labels,
  hidden = [],
}: {
  filter: IssueFilter
  onChange: (filter: IssueFilter) => void
  projects: Project[]
  users: User[]
  labels: string[]
  hidden?: ListKey[]
}) {
  const count = countActiveFilters(filter)
  const set = (key: ListKey, value: string, on: boolean) =>
    onChange({ ...filter, [key]: toggleIn(filter[key] as string[] | undefined, value, on) })

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button variant="ghost" size="sm" aria-label={`Filter${count ? `, ${count} active` : ""}`} />}
      >
        <FunnelSimpleIcon />
        Filter
        {count ? (
          <span className="rounded-sm bg-foreground/10 px-1 text-[0.625rem] tabular-nums">{count}</span>
        ) : null}
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-48">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Filter by</DropdownMenuLabel>
          {!hidden.includes("state") ? (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <StateIcon state="in_progress" />
                State
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="w-44">
                {ISSUE_STATES.map((state) => (
                  <DropdownMenuCheckboxItem
                    key={state}
                    value={`state:${state}`}
                    label={STATE_LABEL[state]}
                    checked={!!filter.state?.includes(state)}
                    closeOnSelect={false}
                    onCheckedChange={(on) => set("state", state, on)}
                  >
                    <StateIcon state={state} />
                    {STATE_LABEL[state]}
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ) : null}
          {!hidden.includes("priority") ? (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <PriorityIcon priority="high" />
                Priority
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="w-44">
                {PRIORITIES.map((priority) => (
                  <DropdownMenuCheckboxItem
                    key={priority}
                    value={`priority:${priority}`}
                    label={PRIORITY_LABEL[priority]}
                    checked={!!filter.priority?.includes(priority)}
                    closeOnSelect={false}
                    onCheckedChange={(on) => set("priority", priority, on)}
                  >
                    <PriorityIcon priority={priority} />
                    {PRIORITY_LABEL[priority]}
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ) : null}
          {!hidden.includes("assignee") ? (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <UserCircleDashedIcon />
                Assignee
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="w-52">
                <DropdownMenuCheckboxItem
                  value="assignee:me"
                  label="Me"
                  checked={!!filter.assignee?.includes("me")}
                  closeOnSelect={false}
                  onCheckedChange={(on) => set("assignee", "me", on)}
                >
                  Me
                </DropdownMenuCheckboxItem>
                <DropdownMenuCheckboxItem
                  value="assignee:none"
                  label="Unassigned"
                  checked={!!filter.assignee?.includes("none")}
                  closeOnSelect={false}
                  onCheckedChange={(on) => set("assignee", "none", on)}
                >
                  <UserCircleDashedIcon className="text-muted-foreground" />
                  Unassigned
                </DropdownMenuCheckboxItem>
                <DropdownMenuSeparator />
                {users
                  .filter(
                    (user) =>
                      !user.deactivatedAt || !!filter.assignee?.includes(user.id)
                  )
                  .map((user) => (
                    <DropdownMenuCheckboxItem
                      key={user.id}
                      value={`assignee:${user.id}`}
                      label={user.displayName}
                      checked={!!filter.assignee?.includes(user.id)}
                      closeOnSelect={false}
                      onCheckedChange={(on) => set("assignee", user.id, on)}
                    >
                      <UserAvatar user={user} size="xs" />
                      {user.displayName}
                    </DropdownMenuCheckboxItem>
                  ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ) : null}
          {!hidden.includes("project") && projects.length > 1 ? (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <ProjectMark projectKey="P" />
                Project
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="w-52">
                {projects.map((project) => (
                  <DropdownMenuCheckboxItem
                    key={project.id}
                    value={`project:${project.key}`}
                    label={project.name}
                    checked={!!filter.project?.includes(project.key)}
                    closeOnSelect={false}
                    onCheckedChange={(on) => set("project", project.key, on)}
                  >
                    <ProjectMark projectKey={project.key} />
                    {project.name}
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ) : null}
          {labels.length ? (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <span aria-hidden className="size-2 rounded-full bg-sky-500" />
                Label
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="max-h-72 w-60">
                {labels.map((label) => (
                  <DropdownMenuCheckboxItem
                    key={label}
                    value={`label:${label}`}
                    label={label}
                    checked={!!filter.label?.includes(label)}
                    closeOnSelect={false}
                    onCheckedChange={(on) => set("label", label, on)}
                  >
                    <LabelChip label={label} className="border-0 px-0" />
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ) : null}
          <DropdownMenuCheckboxItem
            value="needsInput"
            label="Needs input"
            checked={!!filter.needsInput}
            closeOnSelect={false}
            onCheckedChange={(on) => onChange({ ...filter, needsInput: on || undefined })}
          >
            <QuestionIcon className="text-amber-500" />
            Needs input
          </DropdownMenuCheckboxItem>
        </DropdownMenuGroup>
        {count ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={() =>
                onChange({ q: filter.q, ...Object.fromEntries(hidden.map((k) => [k, filter[k]])) })
              }
            >
              <XIcon />
              Clear filters
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Active filters as removable chips under the header. */
export function FilterChips({
  filter,
  onChange,
  projects,
  users,
  hidden = [],
}: {
  filter: IssueFilter
  onChange: (filter: IssueFilter) => void
  projects: Project[]
  users: User[]
  hidden?: ListKey[]
}) {
  const chips: { id: string; text: React.ReactNode; remove: () => void }[] = []
  const without = (key: ListKey, value: string) => () =>
    onChange({ ...filter, [key]: toggleIn(filter[key] as string[] | undefined, value, false) })

  if (!hidden.includes("state"))
    filter.state?.forEach((s: IssueState) =>
      chips.push({
        id: `state:${s}`,
        text: (
          <>
            <StateIcon state={s} className="size-3" />
            {STATE_LABEL[s]}
          </>
        ),
        remove: without("state", s),
      })
    )
  if (!hidden.includes("priority"))
    filter.priority?.forEach((p: Priority) =>
      chips.push({
        id: `priority:${p}`,
        text: (
          <>
            <PriorityIcon priority={p} className="size-3" />
            {PRIORITY_LABEL[p]}
          </>
        ),
        remove: without("priority", p),
      })
    )
  if (!hidden.includes("assignee"))
    filter.assignee?.forEach((a) =>
      chips.push({
        id: `assignee:${a}`,
        text:
          a === "me"
            ? "Assignee: me"
            : a === "none"
              ? "Unassigned"
              : `Assignee: ${users.find((u) => u.id === a)?.displayName ?? a}`,
        remove: without("assignee", a),
      })
    )
  if (!hidden.includes("project"))
    filter.project?.forEach((p) =>
      chips.push({
        id: `project:${p}`,
        text: `Project: ${projects.find((x) => x.key === p || x.id === p)?.name ?? p}`,
        remove: without("project", p),
      })
    )
  filter.label?.forEach((l) =>
    chips.push({ id: `label:${l}`, text: `Label: ${l}`, remove: without("label", l) })
  )
  if (filter.needsInput)
    chips.push({
      id: "needsInput",
      text: "Needs input",
      remove: () => onChange({ ...filter, needsInput: undefined }),
    })

  if (!chips.length) return null
  return (
    <ul className="flex flex-wrap items-center gap-1" aria-label="Active filters">
      {chips.map((chip) => (
        <li
          key={chip.id}
          className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-muted/40 pr-0.5 pl-2 text-[0.6875rem]"
        >
          {chip.text}
          <button
            type="button"
            onClick={chip.remove}
            aria-label={`Remove filter ${typeof chip.text === "string" ? chip.text : chip.id}`}
            className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/30"
          >
            <XIcon className="size-3" />
          </button>
        </li>
      ))}
    </ul>
  )
}

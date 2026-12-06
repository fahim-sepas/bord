"use client"

import type { Estimate, IssueState, Priority, Project, User } from "@bord/contracts"
import {
  CalendarBlankIcon,
  HashIcon,
  PlusIcon,
  TagIcon,
  UserCircleDashedIcon,
  XIcon,
} from "@phosphor-icons/react"
import { cn } from "cn"
import * as React from "react"

import { UserAvatar } from "@/components/common/actor"
import { LabelChip } from "@/components/common/label-chip"
import { PriorityIcon } from "@/components/common/priority-icon"
import { StateIcon } from "@/components/common/state-icon"
import { Button } from "@/components/ui/button"
import { Calendar } from "@/components/ui/calendar"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { shortDate, isOverdue } from "@/lib/format"
import {
  ESTIMATES,
  ISSUE_STATES,
  PRIORITIES,
  PRIORITY_LABEL,
  STATE_LABEL,
  isClosedState,
} from "@/lib/meta"

type TriggerProps = {
  /** "chip": bordered pill (issue header, new issue); "ghost": bare (rows). */
  look?: "chip" | "ghost"
  className?: string
  disabled?: boolean
}

function triggerButton({ look = "chip", className, disabled }: TriggerProps, label: string) {
  return (
    <Button
      variant={look === "chip" ? "outline" : "ghost"}
      size="sm"
      aria-label={label}
      disabled={disabled}
      className={cn(
        "max-w-full justify-start gap-1.5 font-normal",
        look === "ghost" && "h-6 px-1.5",
        className
      )}
    />
  )
}

export function StatePicker({
  value,
  onChange,
  showLabel = true,
  ...trigger
}: TriggerProps & {
  value: IssueState
  onChange: (state: IssueState) => void
  showLabel?: boolean
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={triggerButton(trigger, `State: ${STATE_LABEL[value]}`)}>
        <StateIcon state={value} />
        {showLabel ? <span className="truncate">{STATE_LABEL[value]}</span> : null}
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-44">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Set state</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={value}
            onValueChange={(next) => next !== value && onChange(next as IssueState)}
          >
            {ISSUE_STATES.map((state) => (
              <DropdownMenuRadioItem key={state} value={state}>
                <StateIcon state={state} />
                {STATE_LABEL[state]}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function PriorityPicker({
  value,
  onChange,
  showLabel = true,
  ...trigger
}: TriggerProps & {
  value: Priority
  onChange: (priority: Priority) => void
  showLabel?: boolean
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={triggerButton(trigger, `Priority: ${PRIORITY_LABEL[value]}`)}>
        <PriorityIcon priority={value} />
        {showLabel ? (
          <span className={cn("truncate", value === "none" && "text-muted-foreground")}>
            {value === "none" ? "Priority" : PRIORITY_LABEL[value]}
          </span>
        ) : null}
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-44">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Set priority</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={value}
            onValueChange={(next) => next !== value && onChange(next as Priority)}
          >
            {PRIORITIES.map((priority) => (
              <DropdownMenuRadioItem key={priority} value={priority}>
                <PriorityIcon priority={priority} />
                {PRIORITY_LABEL[priority]}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const UNASSIGNED = "__none"

/** Assignees are always people: agents work tasks, a human stays accountable. */
export function AssigneePicker({
  value,
  users,
  onChange,
  showLabel = true,
  ...trigger
}: TriggerProps & {
  value: string | null
  users: User[]
  onChange: (userId: string | null) => void
  showLabel?: boolean
}) {
  const current = users.find((u) => u.id === value) ?? null
  // Deactivated people can't be newly assigned, but an existing one still shows.
  const selectable = users.filter((user) => !user.deactivatedAt || user.id === value)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={triggerButton(trigger, `Assignee: ${current?.displayName ?? "Unassigned"}`)}
      >
        {current ? (
          <UserAvatar user={current} size="xs" />
        ) : (
          <UserCircleDashedIcon className="text-muted-foreground" />
        )}
        {showLabel ? (
          <span className={cn("truncate", !current && "text-muted-foreground")}>
            {current?.displayName ?? "Assignee"}
          </span>
        ) : null}
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-52">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Assign to a person</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={value ?? UNASSIGNED}
            onValueChange={(next) => {
              const id = next === UNASSIGNED ? null : next
              if (id !== value) onChange(id)
            }}
          >
            <DropdownMenuRadioItem value={UNASSIGNED} label="Unassigned">
              <UserCircleDashedIcon className="text-muted-foreground" />
              Unassigned
            </DropdownMenuRadioItem>
            {selectable.map((user) => (
              <DropdownMenuRadioItem key={user.id} value={user.id} label={user.displayName}>
                <UserAvatar user={user} size="xs" />
                {user.displayName}
                <span className="text-muted-foreground">@{user.username}</span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const NO_ESTIMATE = "__none"

export function EstimatePicker({
  value,
  onChange,
  ...trigger
}: TriggerProps & {
  value: Estimate | null
  onChange: (estimate: Estimate | null) => void
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={triggerButton(trigger, `Estimate: ${value ? `${value} points` : "none"}`)}
      >
        <HashIcon className="text-muted-foreground" />
        <span className={cn(!value && "text-muted-foreground")}>
          {value ? `${value} pt${value === 1 ? "" : "s"}` : "Estimate"}
        </span>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-40">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Story points</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={value ? String(value) : NO_ESTIMATE}
            onValueChange={(next) => {
              const estimate = next === NO_ESTIMATE ? null : (Number(next) as Estimate)
              if (estimate !== value) onChange(estimate)
            }}
          >
            <DropdownMenuRadioItem value={NO_ESTIMATE}>No estimate</DropdownMenuRadioItem>
            {ESTIMATES.map((points) => (
              <DropdownMenuRadioItem key={points} value={String(points)}>
                {points} point{points === 1 ? "" : "s"}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function DueDatePicker({
  value,
  onChange,
  state,
  ...trigger
}: TriggerProps & {
  value: string | null
  onChange: (date: string | null) => void
  state?: IssueState
}) {
  const [open, setOpen] = React.useState(false)
  const overdue = value && isOverdue(value) && !(state && isClosedState(state))
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={triggerButton(trigger, `Due date: ${value ? shortDate(value) : "none"}`)}
      >
        <CalendarBlankIcon className={cn(overdue ? "text-destructive" : "text-muted-foreground")} />
        <span className={cn(!value && "text-muted-foreground", overdue && "text-destructive")}>
          {value ? shortDate(value) : "Due date"}
        </span>
      </PopoverTrigger>
      <PopoverContent className="w-auto gap-2 p-2" align="start">
        <Calendar
          value={value ?? undefined}
          onValueChange={(next) => {
            if (typeof next === "string") {
              onChange(next)
              setOpen(false)
            }
          }}
        />
        {value ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              onChange(null)
              setOpen(false)
            }}
          >
            <XIcon />
            Clear due date
          </Button>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}

const LABEL_RE = /^[a-z0-9][a-z0-9_.-]{0,63}=[^\s=][^\n]{0,255}$/

/** Labels are `key=value`. Known labels come from the issues in view; new ones are typed. */
export function LabelsPicker({
  value,
  known,
  onChange,
  ...trigger
}: TriggerProps & {
  value: string[]
  known: string[]
  onChange: (labels: string[]) => void
}) {
  const [draft, setDraft] = React.useState("")
  const options = React.useMemo(
    () => Array.from(new Set([...known, ...value])).sort(),
    [known, value]
  )
  const valid = LABEL_RE.test(draft.trim())
  const toggle = (label: string, on: boolean) =>
    onChange(on ? [...value, label] : value.filter((l) => l !== label))

  function addDraft() {
    const label = draft.trim()
    if (!LABEL_RE.test(label)) return
    if (!value.includes(label)) onChange([...value, label])
    setDraft("")
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={triggerButton(trigger, `Labels: ${value.join(", ") || "none"}`)}>
        <TagIcon className="text-muted-foreground" />
        <span className={cn(!value.length && "text-muted-foreground")}>
          {value.length ? `${value.length} label${value.length === 1 ? "" : "s"}` : "Labels"}
        </span>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-64">
        {/* Not a <form>: pickers sit inside forms (the new-issue dialog), and React
            bubbles a submit through the portal to the outer form, which would submit it. */}
        <div className="flex gap-1 p-1">
          <Input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault()
                e.stopPropagation()
                addDraft()
                return
              }
              // Keep typing in the field instead of the menu's typeahead.
              if (e.key !== "Escape") e.stopPropagation()
            }}
            placeholder="key=value, e.g. type=bug"
            aria-label="New label"
            className="h-7 text-xs"
          />
          <Button type="button" size="icon" variant="outline" disabled={!valid} aria-label="Add label" onClick={addDraft}>
            <PlusIcon />
          </Button>
        </div>
        {options.length ? <DropdownMenuSeparator /> : null}
        <DropdownMenuGroup>
          {options.map((label) => (
            <DropdownMenuCheckboxItem
              key={label}
              value={label}
              label={label}
              checked={value.includes(label)}
              closeOnSelect={false}
              onCheckedChange={(on) => toggle(label, on)}
            >
              <LabelChip label={label} className="border-0 px-0" />
            </DropdownMenuCheckboxItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function ProjectPicker({
  value,
  projects,
  onChange,
  ...trigger
}: TriggerProps & {
  value: string | null
  projects: Project[]
  onChange: (projectId: string) => void
}) {
  const current = projects.find((p) => p.id === value) ?? null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={triggerButton(trigger, `Project: ${current?.name ?? "none"}`)}>
        <ProjectMark projectKey={current?.key ?? "?"} />
        <span className={cn("truncate", !current && "text-muted-foreground")}>
          {current?.name ?? "Project"}
        </span>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-52">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Project</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={value}
            onValueChange={(next) => next && onChange(next as string)}
          >
            {projects.map((project) => (
              <DropdownMenuRadioItem key={project.id} value={project.id} label={project.name}>
                <ProjectMark projectKey={project.key} />
                {project.name}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function ProjectMark({ projectKey, className }: { projectKey: string; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-[4px] bg-foreground/10 px-0.5 font-mono text-[0.5rem] font-semibold tracking-tight text-foreground/80",
        className
      )}
    >
      {projectKey.slice(0, 3)}
    </span>
  )
}

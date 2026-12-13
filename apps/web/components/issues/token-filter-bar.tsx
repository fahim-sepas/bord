"use client"

import type { IssueState, Priority, User } from "@bord/contracts"
import { MagnifyingGlassIcon, XIcon } from "@phosphor-icons/react"
import {
  TokenInput,
  TokenInputEditor,
  TokenInputToken,
  TokenInputTokenRemove,
  type TokenInputValue,
} from "@ui-sdk/react/token-input"
import {
  TriggerMenu,
  TriggerMenuContent,
  TriggerMenuEmpty,
  TriggerMenuItem,
  TriggerMenuList,
  type TriggerDefinition,
  type TriggerMenuDataItem,
} from "@ui-sdk/react/trigger-menu"
import { cn } from "cn"
import * as React from "react"

import { PriorityIcon } from "@/components/common/priority-icon"
import { StateIcon } from "@/components/common/state-icon"
import type { IssueFilter } from "@/lib/filters"
import { ISSUE_STATES, PRIORITIES, PRIORITY_LABEL, STATE_LABEL } from "@/lib/meta"

type FilterTokenType = "assignee" | "priority" | "state" | "label" | "flag"

function filterToTokens(filter: IssueFilter, users: User[]): TokenInputValue {
  const segments: TokenInputValue = []
  for (const state of filter.state ?? []) {
    segments.push({ type: "state", value: state, label: STATE_LABEL[state] })
  }
  for (const priority of filter.priority ?? []) {
    segments.push({ type: "priority", value: priority, label: PRIORITY_LABEL[priority] })
  }
  for (const assignee of filter.assignee ?? []) {
    const label =
      assignee === "me"
        ? "@me"
        : assignee === "none"
          ? "@unassigned"
          : `@${users.find((u) => u.id === assignee)?.username ?? assignee}`
    segments.push({ type: "assignee", value: assignee, label })
  }
  for (const label of filter.label ?? []) {
    segments.push({ type: "label", value: label, label: `#${label}` })
  }
  if (filter.needsInput) {
    segments.push({ type: "flag", value: "needsInput", label: "needs:input" })
  }
  if (filter.q) segments.push(filter.q)
  return segments
}

function tokensToFilter(
  segments: TokenInputValue,
  base: IssueFilter
): IssueFilter {
  const states: IssueState[] = []
  const priorities: Priority[] = []
  const assignees: string[] = []
  const labels: string[] = []
  let needsInput = false
  const textParts: string[] = []

  for (const seg of segments) {
    if (typeof seg === "string") {
      textParts.push(seg)
      continue
    }
    const type = seg.type as FilterTokenType
    if (type === "state" && !states.includes(seg.value as IssueState)) {
      states.push(seg.value as IssueState)
    } else if (type === "priority" && !priorities.includes(seg.value as Priority)) {
      priorities.push(seg.value as Priority)
    } else if (type === "assignee" && !assignees.includes(seg.value)) {
      assignees.push(seg.value)
    } else if (type === "label" && !labels.includes(seg.value)) {
      labels.push(seg.value)
    } else if (type === "flag" && seg.value === "needsInput") {
      needsInput = true
    }
  }

  const q = textParts.join(" ").trim()
  return {
    project: base.project,
    state: states.length ? states : undefined,
    priority: priorities.length ? priorities : undefined,
    assignee: assignees.length ? assignees : undefined,
    label: labels.length ? labels : undefined,
    needsInput: needsInput ? true : undefined,
    q: q || undefined,
  }
}

export function TokenFilterBar({
  filter,
  onChange,
  users,
  labels,
  hidden = [],
  className,
}: {
  filter: IssueFilter
  onChange: (next: IssueFilter) => void
  users: User[]
  labels: string[]
  hidden?: ("project" | "state" | "assignee" | "priority" | "label")[]
  className?: string
}) {
  const filterKey = JSON.stringify({
    s: filter.state,
    p: filter.priority,
    a: filter.assignee,
    l: filter.label,
    n: filter.needsInput,
    q: filter.q,
    // Deep links carry assignee ids; when users load, @<uuid> becomes @username.
    u: users.length,
  })
  const [segments, setSegments] = React.useState<TokenInputValue>(() =>
    filterToTokens(filter, users)
  )
  const [syncedKey, setSyncedKey] = React.useState(filterKey)
  if (filterKey !== syncedKey) {
    setSyncedKey(filterKey)
    const next = filterToTokens(filter, users)
    // The debounced echo of what was typed trims trailing spaces. If only whitespace
    // differs, keep the local segments so spaces aren't eaten mid-typing.
    const localText = segments.filter((seg) => typeof seg === "string").join(" ")
    const nextText = next.filter((seg) => typeof seg === "string").join(" ")
    if (localText.trim() !== nextText.trim() || localText === nextText) setSegments(next)
  }

  const debounceRef = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  React.useEffect(() => () => clearTimeout(debounceRef.current), [])

  const triggers = React.useMemo<TriggerDefinition[]>(() => {
    const defs: TriggerDefinition[] = []
    if (!hidden.includes("state")) {
      defs.push({
        char: ":",
        type: "state",
        items: [
          ...ISSUE_STATES.map((s) => ({ value: s, label: STATE_LABEL[s] })),
          { value: "needsInput", label: "needs:input", keywords: ["blocked", "question"] },
        ],
      })
    }
    if (!hidden.includes("priority")) {
      defs.push({
        char: "!",
        type: "priority",
        items: PRIORITIES.map((p) => ({ value: p, label: PRIORITY_LABEL[p] })),
      })
    }
    if (!hidden.includes("assignee")) {
      defs.push({
        char: "@",
        type: "assignee",
        items: [
          { value: "me", label: "@me", keywords: ["myself", "assigned"] },
          { value: "none", label: "@unassigned", keywords: ["nobody"] },
          ...users
            .filter((u) => !u.deactivatedAt)
            .map((u) => ({
              value: u.id,
              label: `@${u.username}`,
              keywords: [u.displayName],
            })),
        ],
      })
    }
    if (!hidden.includes("label") && labels.length > 0) {
      defs.push({
        char: "#",
        type: "label",
        items: labels.map((l) => ({ value: l, label: `#${l}` })),
      })
    }
    return defs
  }, [hidden, labels, users])

  function handleChange(next: TokenInputValue) {
    const normalized: TokenInputValue = next.map((seg) =>
      typeof seg !== "string" && seg.type === "state" && seg.value === "needsInput"
        ? { ...seg, type: "flag" }
        : seg
    )
    setSegments(normalized)
    const parsed = tokensToFilter(normalized, filter)
    const textChangedOnly =
      JSON.stringify({ ...parsed, q: undefined }) === JSON.stringify({ ...filter, q: undefined })
    clearTimeout(debounceRef.current)
    if (textChangedOnly) {
      debounceRef.current = setTimeout(() => onChange(parsed), 220)
    } else {
      onChange(parsed)
    }
  }

  return (
    <div
      className={cn(
        "relative flex min-h-7 min-w-44 flex-1 items-center gap-1.5 rounded-md border border-input bg-input/20 px-2 py-0.5 text-xs focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/25 sm:max-w-sm dark:bg-input/30",
        className
      )}
    >
      <MagnifyingGlassIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <TokenInput
        value={segments}
        onValueChange={handleChange}
        tokenDeletion="whole"
        renderToken={(token) => (
          <TokenInputToken className="mr-1 inline-flex h-5 items-center gap-1 rounded-sm border border-border bg-background px-1.5 text-[0.6875rem] font-medium text-foreground">
            {token.type === "state" ? (
              <StateIcon state={token.value as IssueState} className="size-3" />
            ) : token.type === "priority" ? (
              <PriorityIcon priority={token.value as Priority} className="size-3" />
            ) : null}
            <span>{token.label}</span>
            <TokenInputTokenRemove
              aria-label={`Remove ${token.label}`}
              className="ml-0.5 inline-flex size-3.5 items-center justify-center rounded-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <XIcon className="size-2.5" aria-hidden />
            </TokenInputTokenRemove>
          </TokenInputToken>
        )}
      >
        <TokenInputEditor
          aria-label="Search or filter issues"
          placeholder="Search… (:state !priority @person #label)"
          className="min-h-5 w-full bg-transparent text-xs outline-none placeholder:text-muted-foreground"
        />
        <TriggerMenu triggers={triggers}>
          <TriggerMenuContent className="z-50 max-h-60 w-56 overflow-y-auto rounded-lg bg-popover p-1 text-xs text-popover-foreground shadow-md ring-1 ring-foreground/10">
            <TriggerMenuEmpty className="px-2 py-1.5 text-muted-foreground">
              No filter matches
            </TriggerMenuEmpty>
            <TriggerMenuList>
              {(state) =>
                (state.items as TriggerMenuDataItem[]).map((item) => (
                  <TriggerMenuItem
                    key={`${state.trigger ?? ""}:${String(item.value)}`}
                    value={item.value}
                    label={item.label}
                    className="flex min-h-7 cursor-default items-center gap-2 rounded-md px-2 py-1 data-highlighted:bg-accent data-highlighted:text-accent-foreground"
                  >
                    <span className="truncate font-medium">{item.label}</span>
                  </TriggerMenuItem>
                ))
              }
            </TriggerMenuList>
          </TriggerMenuContent>
        </TriggerMenu>
      </TokenInput>
    </div>
  )
}

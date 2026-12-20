"use client"

import type { Issue, User } from "@bord/contracts"
import { CommandIcon, HashIcon } from "@phosphor-icons/react"
import { useQueryClient } from "@tanstack/react-query"
import {
  TriggerMenu,
  TriggerMenuContent,
  TriggerMenuEmpty,
  TriggerMenuInput,
  TriggerMenuItem,
  TriggerMenuList,
  TriggerMenuStatus,
  type TriggerDefinition,
  type TriggerMenuDataItem,
} from "@ui-sdk/react/trigger-menu"
import { cn } from "cn"
import * as React from "react"

import { UserAvatar } from "@/components/common/actor"
import { StateIcon } from "@/components/common/state-icon"
import { Button } from "@/components/ui/button"
import { Kbd } from "@/components/ui/kbd"
import { byId, selectFlattened, type CursorPages } from "@/lib/paging"
import { keys } from "@/lib/queries"

type SlashTemplate = {
  value: string
  label: string
  hint: string
  snippet: string
}

const SLASH_TEMPLATES: SlashTemplate[] = [
  {
    value: "handoff",
    label: "handoff",
    hint: "Agent handoff brief",
    snippet: "**Goal:** \n**Constraints:** \n**Verify with:** ",
  },
  {
    value: "criteria",
    label: "criteria",
    hint: "Acceptance checklist",
    snippet: "**Acceptance criteria:**\n- [ ] \n- [ ] ",
  },
  {
    value: "decision",
    label: "decision",
    hint: "Human decision record",
    snippet: "**Decision:** \n**Rationale:** \n**Proceed with:** ",
  },
  {
    value: "verify",
    label: "verify",
    hint: "Proof & verification",
    snippet: "**Commit:** \n**Tests:** \n**Notes:** ",
  },
]

const TEMPLATE_BY_VALUE = new Map(SLASH_TEMPLATES.map((t) => [t.value, t]))

/**
 * Rich markdown textarea powered by ui-sdk TriggerMenu:
 * - `@` suggests teammates
 * - `#` suggests cached issues (`#API-12`)
 * - `/` inserts structured human-agent collaboration templates
 */
export function MentionTextarea({
  value,
  onChange,
  users,
  onSubmit,
  label,
  placeholder,
  className,
  autoFocus,
  disabled,
}: {
  value: string
  onChange: (value: string) => void
  users: User[]
  onSubmit?: () => void
  label: string
  placeholder?: string
  className?: string
  autoFocus?: boolean
  disabled?: boolean
}) {
  const client = useQueryClient()

  const userItems = React.useMemo(
    () =>
      users
        .filter((u) => !u.deactivatedAt)
        .map((u) => ({
          value: `user:${u.username}`,
          label: u.username,
          keywords: [u.displayName],
        })),
    [users]
  )
  const byUsername = React.useMemo(() => new Map(users.map((u) => [u.username, u])), [users])

  const collectIssues = React.useCallback(() => {
    const map = new Map<string, Issue>()
    for (const [, data] of client.getQueriesData<CursorPages<Issue>>({
      queryKey: keys.issuesAll,
    })) {
      if (!data) continue
      for (const issue of selectFlattened(data, byId)) map.set(issue.key, issue)
    }
    return map
  }, [client])

  // Follows the query cache so #-autocomplete fills in once issues load, not just at mount.
  const [cachedIssues, setCachedIssues] = React.useState(collectIssues)

  React.useEffect(() => {
    const sync = () => {
      const next = collectIssues()
      setCachedIssues((prev) => {
        if (prev.size === next.size && [...next].every(([key, issue]) => prev.get(key) === issue)) {
          return prev
        }
        return next
      })
    }
    sync()
    return client.getQueryCache().subscribe((event) => {
      const root = event.query.queryKey[0]
      if (root === "issues" || root === "issue") sync()
    })
  }, [client, collectIssues])

  const issueItems = React.useMemo(
    () =>
      [...cachedIssues.values()].slice(0, 60).map((issue) => ({
        value: `issue:${issue.key}`,
        label: issue.key,
        keywords: [issue.title],
      })),
    [cachedIssues]
  )

  const slashItems = React.useMemo(
    () =>
      SLASH_TEMPLATES.map((t) => ({
        value: `slash:${t.value}`,
        label: t.label,
        keywords: [t.hint],
      })),
    []
  )

  const triggers = React.useMemo<TriggerDefinition[]>(
    () => [
      {
        char: "@",
        items: userItems,
        insert: (item) => `@${String(item.label)} `,
      },
      {
        char: "#",
        items: issueItems,
        insert: (item) => `${String(item.label)} `,
      },
      {
        char: "/",
        items: slashItems,
        insert: (item) => {
          const key = String(item.value).replace(/^slash:/, "")
          return TEMPLATE_BY_VALUE.get(key)?.snippet ?? `/${item.label} `
        },
      },
    ],
    [issueItems, slashItems, userItems]
  )

  return (
    <TriggerMenu triggers={triggers}>
      <TriggerMenuInput
        aria-label={label}
        placeholder={placeholder}
        value={value}
        autoFocus={autoFocus}
        disabled={disabled}
        onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => onChange(e.target.value)}
        onKeyDown={(e: React.KeyboardEvent<HTMLTextAreaElement>) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.defaultPrevented) {
            e.preventDefault()
            onSubmit?.()
          }
        }}
        className={cn(
          "field-sizing-content min-h-20 w-full resize-none bg-transparent px-3 py-2.5 text-sm outline-none placeholder:text-muted-foreground md:text-xs/relaxed",
          className
        )}
      />
      <span className="sr-only">
        <TriggerMenuStatus />
      </span>
      <TriggerMenuContent className="max-h-64 w-72 overflow-y-auto rounded-lg bg-popover p-1 text-xs text-popover-foreground shadow-md ring-1 ring-foreground/10">
        <TriggerMenuEmpty className="px-2 py-1.5 text-muted-foreground">No matches</TriggerMenuEmpty>
        <TriggerMenuList>
          {(state) =>
            (state.items as TriggerMenuDataItem[]).map((item) => {
              const raw = String(item.value)
              if (raw.startsWith("user:")) {
                const username = raw.slice(5)
                const user = byUsername.get(username)
                return (
                  <TriggerMenuItem
                    key={raw}
                    value={item.value}
                    label={item.label}
                    className="flex min-h-7 cursor-default items-center gap-2 rounded-md px-2 py-1 data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground"
                  >
                    {user ? <UserAvatar user={user} size="xs" /> : null}
                    <span className="truncate font-medium">{user?.displayName ?? item.label}</span>
                    <span className="ml-auto text-muted-foreground">@{username}</span>
                  </TriggerMenuItem>
                )
              }
              if (raw.startsWith("issue:")) {
                const key = raw.slice(6)
                const issue = cachedIssues.get(key)
                return (
                  <TriggerMenuItem
                    key={raw}
                    value={item.value}
                    label={item.label}
                    className="flex min-h-7 cursor-default items-center gap-2 rounded-md px-2 py-1 data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground"
                  >
                    {issue ? (
                      <StateIcon state={issue.state} className="size-3.5 shrink-0" />
                    ) : (
                      <HashIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <span className="shrink-0 font-mono text-[0.6875rem] text-muted-foreground">
                      {key}
                    </span>
                    <span className="truncate">{issue?.title ?? key}</span>
                  </TriggerMenuItem>
                )
              }
              const template = TEMPLATE_BY_VALUE.get(raw.replace(/^slash:/, ""))
              return (
                <TriggerMenuItem
                  key={raw}
                  value={item.value}
                  label={item.label}
                  className="flex min-h-7 cursor-default items-center gap-2 rounded-md px-2 py-1 data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground"
                >
                  <CommandIcon className="size-3.5 shrink-0 text-violet-500" aria-hidden />
                  <span className="font-mono font-medium">/{item.label}</span>
                  {template ? (
                    <span className="ml-auto truncate text-muted-foreground">{template.hint}</span>
                  ) : null}
                </TriggerMenuItem>
              )
            })
          }
        </TriggerMenuList>
      </TriggerMenuContent>
    </TriggerMenu>
  )
}

export function CommentComposer({
  users,
  onSubmit,
  pending,
  disabled,
  disabledReason,
}: {
  users: User[]
  onSubmit: (body: string) => Promise<unknown>
  pending: boolean
  disabled?: boolean
  disabledReason?: string
}) {
  const [body, setBody] = React.useState("")
  const canSend = body.trim().length > 0 && !pending && !disabled

  async function send() {
    if (!canSend) return
    try {
      await onSubmit(body.trim())
      setBody("")
    } catch {
      // Caller toasts; keep draft intact.
    }
  }

  return (
    <form
      className="rounded-lg border bg-card shadow-xs focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/20"
      onSubmit={(e) => {
        e.preventDefault()
        void send()
      }}
    >
      <MentionTextarea
        value={body}
        onChange={setBody}
        users={users}
        onSubmit={() => void send()}
        disabled={disabled}
        label="Comment"
        placeholder="Leave a comment… Type @ to mention, # to link issues, / for templates."
      />
      <div className="flex items-center justify-between gap-2 border-t px-2 py-1.5">
        <p className="truncate px-1 text-[0.6875rem] text-muted-foreground">
          {disabled && disabledReason
            ? disabledReason
            : "@mention · #issue · /templates — agents and teammates see this."}
        </p>
        <Button type="submit" size="sm" disabled={!canSend}>
          {pending ? "Sending…" : "Comment"}
          <Kbd className="bg-primary-foreground/15 text-primary-foreground">⌘↵</Kbd>
        </Button>
      </div>
    </form>
  )
}

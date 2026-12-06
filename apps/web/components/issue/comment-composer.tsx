"use client"

import type { User } from "@bord/contracts"
import { cn } from "cn"
import {
  TriggerMenu,
  TriggerMenuContent,
  TriggerMenuEmpty,
  TriggerMenuInput,
  TriggerMenuItem,
  TriggerMenuList,
  TriggerMenuStatus,
  type TriggerMenuDataItem,
} from "@ui-sdk/react/trigger-menu"
import * as React from "react"

import { UserAvatar } from "@/components/common/actor"
import { Button } from "@/components/ui/button"
import { Kbd } from "@/components/ui/kbd"

/**
 * A markdown textarea where `@` suggests people. Mentions insert `@username`,
 * which the api turns into inbox items.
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
}: {
  value: string
  onChange: (value: string) => void
  users: User[]
  onSubmit?: () => void
  label: string
  placeholder?: string
  className?: string
  autoFocus?: boolean
}) {
  const items = React.useMemo(
    () =>
      users
        .filter((u) => !u.deactivatedAt)
        .map((u) => ({
          value: u.username,
          label: u.username,
          keywords: [u.displayName],
        })),
    [users]
  )
  const byUsername = React.useMemo(() => new Map(users.map((u) => [u.username, u])), [users])

  return (
    <TriggerMenu
      triggers={[{ char: "@", items, insert: (item) => `@${item.value} ` }]}
    >
      <TriggerMenuInput
        aria-label={label}
        placeholder={placeholder}
        value={value}
        autoFocus={autoFocus}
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
      <TriggerMenuContent className="max-h-60 w-56 overflow-y-auto rounded-lg bg-popover p-1 text-xs text-popover-foreground shadow-md ring-1 ring-foreground/10">
        <TriggerMenuEmpty className="px-2 py-1.5 text-muted-foreground">No one found</TriggerMenuEmpty>
        <TriggerMenuList>
          {(state) =>
            (state.items as TriggerMenuDataItem[]).map((item) => {
              const user = byUsername.get(String(item.value))
              return (
                <TriggerMenuItem
                  key={String(item.value)}
                  value={item.value}
                  label={item.label}
                  className="flex min-h-7 cursor-default items-center gap-2 rounded-md px-2 py-1 data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground"
                >
                  {user ? <UserAvatar user={user} size="xs" /> : null}
                  <span className="font-medium">{user?.displayName ?? item.label}</span>
                  <span className="text-muted-foreground">@{String(item.value)}</span>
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
      // The caller toasts; keep the draft so nothing is lost.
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
        label="Comment"
        placeholder="Leave a comment… Markdown and @mentions work."
      />
      <div className="flex items-center justify-between gap-2 border-t px-2 py-1.5">
        <p className="truncate px-1 text-[0.6875rem] text-muted-foreground">
          {disabled && disabledReason ? disabledReason : "Agents and teammates see this in the thread."}
        </p>
        <Button type="submit" size="sm" disabled={!canSend}>
          {pending ? "Sending…" : "Comment"}
          <Kbd className="bg-primary-foreground/15 text-primary-foreground">⌘↵</Kbd>
        </Button>
      </div>
    </form>
  )
}

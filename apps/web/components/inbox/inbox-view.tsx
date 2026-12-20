"use client"

import type { InboxItem, InboxKind } from "@bord/contracts"
import {
  ArrowsLeftRightIcon,
  ArrowBendUpLeftIcon,
  ArrowRightIcon,
  AtIcon,
  BellIcon,
  ChatCircleIcon,
  CheckCircleIcon,
  ChecksIcon,
  EnvelopeOpenIcon,
  EnvelopeSimpleIcon,
  HourglassMediumIcon,
  QuestionIcon,
  TrayIcon,
  UserCirclePlusIcon,
  XCircleIcon,
  type Icon,
} from "@phosphor-icons/react"
import { useShortcut } from "@ui-sdk/react/shortcuts"
import { cn } from "cn"
import Link from "next/link"
import { useCallback, useState } from "react"

import { ActorAvatar, ActorName } from "@/components/common/actor"
import { Continuation } from "@/components/common/continuation"
import { QueryError } from "@/components/common/not-available"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Skeleton } from "@/components/ui/skeleton"
import { toast } from "@/components/ui/toast"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { errorMessage } from "@/lib/api"
import { fullDateTime, timeAgo } from "@/lib/format"
import { INBOX_KIND_LABEL } from "@/lib/meta"
import { continuationOf, countWithMore } from "@/lib/pagination"
import { useApprovals, useInbox, useMarkInboxRead } from "@/lib/queries"

const DAY_FORMAT = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" })
const DAY_YEAR_FORMAT = new Intl.DateTimeFormat("en", {
  month: "short",
  day: "numeric",
  year: "numeric",
})

const KIND_ICON: Record<InboxKind, { icon: Icon; className: string }> = {
  needs_input: { icon: QuestionIcon, className: "text-amber-500" },
  assigned: { icon: UserCirclePlusIcon, className: "text-muted-foreground" },
  mentioned: { icon: AtIcon, className: "text-muted-foreground" },
  state_changed: { icon: ArrowsLeftRightIcon, className: "text-muted-foreground" },
  commented: { icon: ChatCircleIcon, className: "text-muted-foreground" },
  task_completed: { icon: CheckCircleIcon, className: "text-emerald-500" },
  task_failed: { icon: XCircleIcon, className: "text-destructive" },
}

const SKELETON_ROWS = ["one", "two", "three", "four", "five", "six"]

function startOfDay(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

function sectionLabel(iso: string) {
  const date = new Date(iso)
  const today = startOfDay(new Date())
  const yesterdayDate = new Date()
  yesterdayDate.setDate(yesterdayDate.getDate() - 1)
  const yesterday = startOfDay(yesterdayDate)
  const day = startOfDay(date)
  if (day === today) return "Today"
  if (day === yesterday) return "Yesterday"
  return date.getFullYear() === new Date().getFullYear()
    ? DAY_FORMAT.format(date)
    : DAY_YEAR_FORMAT.format(date)
}

type InboxGroup = { key: number; label: string; items: InboxItem[] }

function groupByDay(items: InboxItem[]): InboxGroup[] {
  const groups: InboxGroup[] = []
  for (const item of items) {
    const key = startOfDay(new Date(item.createdAt))
    const last = groups[groups.length - 1]
    if (last && last.key === key) {
      last.items.push(item)
    } else {
      groups.push({ key, label: sectionLabel(item.createdAt), items: [item] })
    }
  }
  return groups
}

function newestFirst(a: InboxItem, b: InboxItem) {
  return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
}

function SectionHeading({ children }: { children: React.ReactNode }) {
  return (
    <div className="bg-muted/40 px-4 py-1.5 md:px-6">
      <h2 className="text-[0.6875rem] font-medium tracking-wide text-muted-foreground uppercase">
        {children}
      </h2>
    </div>
  )
}

type SetRead = (body: { ids?: string[]; read?: boolean }) => void

function InboxRow({ item, setRead }: { item: InboxItem; setRead: SetRead }) {
  const isRead = item.readAt !== null
  const kind = KIND_ICON[item.kind]
  const KindIcon = kind.icon

  return (
    <div
      data-inbox-row
      data-inbox-id={item.id}
      data-inbox-read={isRead ? "true" : "false"}
      tabIndex={-1}
      className={cn(
        "group relative flex min-h-[52px] items-start gap-2.5 border-b border-border/60 px-4 py-2.5 transition-colors hover:bg-muted/50 focus-within:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none md:px-6",
        item.kind === "needs_input" && "border-l-2 border-l-amber-500"
      )}
    >
      <Link
        href={`/issues/${item.issueKey}`}
        onClick={() => {
          if (!isRead) setRead({ ids: [item.id] })
        }}
        className="flex min-w-0 flex-1 items-start gap-2.5 outline-none after:absolute after:inset-0 focus-visible:underline"
      >
        <span
          className={cn(
            "mt-[7px] size-1.5 shrink-0 rounded-full bg-sky-500",
            isRead && "invisible"
          )}
          aria-hidden
        />
        {!isRead ? <span className="sr-only">Unread</span> : null}

        {item.actor ? (
          <ActorAvatar actor={item.actor} size="sm" className="mt-0.5" />
        ) : (
          <span
            className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground"
            aria-hidden
          >
            <BellIcon className="size-3" />
          </span>
        )}

        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5 text-xs">
            <ActorName actor={item.actor} fallback="bord" className="truncate" />
            <span className="shrink-0 text-muted-foreground">{INBOX_KIND_LABEL[item.kind]}</span>
          </div>
          <div className="flex min-w-0 items-baseline gap-2 text-xs">
            <span className="shrink-0 font-mono text-[0.6875rem] text-muted-foreground">
              {item.issueKey}
            </span>
            <span
              className={cn(
                "truncate",
                isRead ? "text-muted-foreground" : "font-medium text-foreground"
              )}
            >
              {item.issueTitle}
            </span>
          </div>
          {item.summary ? (
            <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{item.summary}</p>
          ) : null}
          {item.kind === "needs_input" ? (
            <span className="mt-1 inline-flex items-center gap-1 text-[0.6875rem] font-medium text-amber-600 dark:text-amber-400">
              <ArrowBendUpLeftIcon className="size-3" aria-hidden />
              Reply
            </span>
          ) : null}
        </div>
      </Link>

      <div className="relative z-10 ml-auto flex shrink-0 items-start gap-1.5 pt-0.5">
        <span
          className="text-[0.6875rem] whitespace-nowrap text-muted-foreground"
          title={fullDateTime(item.createdAt)}
          suppressHydrationWarning
        >
          {timeAgo(item.createdAt)}
        </span>
        <KindIcon className={cn("mt-0.5 size-3.5 shrink-0", kind.className)} aria-hidden />
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={isRead ? "Mark as unread" : "Mark as read"}
          className="opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
          onClick={(event) => {
            event.preventDefault()
            event.stopPropagation()
            setRead({ ids: [item.id], read: !isRead })
          }}
        >
          {isRead ? <EnvelopeSimpleIcon /> : <EnvelopeOpenIcon />}
        </Button>
      </div>
    </div>
  )
}

function InboxView() {
  const [tab, setTab] = useState<"unread" | "all">("unread")
  const inbox = useInbox(tab === "unread")
  const inboxPage = continuationOf(inbox)
  const markRead = useMarkInboxRead()
  const approvals = useApprovals()
  const approvalsPage = continuationOf(approvals)
  const approvalCount = approvals.data?.length ?? 0

  const setRead = useCallback<SetRead>(
    (body) => {
      markRead.mutate(body, { onError: (error) => toast.error(errorMessage(error)) })
    },
    [markRead]
  )

  const focusRow = useCallback((delta: number) => {
    const rows = Array.from(document.querySelectorAll<HTMLElement>("[data-inbox-row]"))
    if (rows.length === 0) return
    const active = document.activeElement
    const activeRow = active instanceof Element ? active.closest<HTMLElement>("[data-inbox-row]") : null
    const index = activeRow ? rows.indexOf(activeRow) : -1
    const next =
      index === -1
        ? delta > 0
          ? 0
          : rows.length - 1
        : Math.min(rows.length - 1, Math.max(0, index + delta))
    rows[next]?.focus()
  }, [])

  const toggleFocused = useCallback(() => {
    const active = document.activeElement
    const row = active instanceof Element ? active.closest<HTMLElement>("[data-inbox-row]") : null
    const id = row?.dataset.inboxId
    if (!row || !id) return
    setRead({ ids: [id], read: row.dataset.inboxRead !== "true" })
  }, [setRead])

  useShortcut("j", () => focusRow(1), { repeat: true, description: "Next inbox item" })
  useShortcut("k", () => focusRow(-1), { repeat: true, description: "Previous inbox item" })
  useShortcut("e", toggleFocused, { description: "Toggle inbox item read" })

  const items = inbox.data ?? []
  const unreadCount = items.filter((item) => item.readAt === null).length
  const needsInput = items.filter((item) => item.kind === "needs_input").sort(newestFirst)
  const groups = groupByDay(items.filter((item) => item.kind !== "needs_input").sort(newestFirst))

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b px-4 md:px-6">
        <h1 className="text-sm font-semibold">Inbox</h1>
        {unreadCount > 0 ? (
          <Badge
            variant="secondary"
            title={
              inboxPage.hasNextPage
                ? `${unreadCount}+ unread loaded; more may exist`
                : undefined
            }
          >
            {countWithMore(unreadCount, inboxPage.hasNextPage)}
            <span className="sr-only"> unread</span>
          </Badge>
        ) : null}
        <div className="ml-auto flex items-center gap-2">
          <ToggleGroup
            value={[tab]}
            onValueChange={(value) => setTab(value[0] === "all" ? "all" : "unread")}
            deselectable={false}
            size="sm"
            aria-label="Inbox filter"
          >
            <ToggleGroupItem value="unread">Unread</ToggleGroupItem>
            <ToggleGroupItem value="all">All</ToggleGroupItem>
          </ToggleGroup>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setRead({})}
            disabled={
              (unreadCount === 0 && !inboxPage.hasNextPage) || markRead.isPending
            }
          >
            <ChecksIcon aria-hidden />
            Mark all read
          </Button>
        </div>
      </header>

      {approvalCount > 0 || approvalsPage.hasNextPage ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-amber-500/40 bg-amber-500/10 px-4 py-1.5 text-xs md:px-6">
          <HourglassMediumIcon
            className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
            aria-hidden
          />
          <span className="min-w-0 truncate text-amber-900 dark:text-amber-100">
            {countWithMore(approvalCount, approvalsPage.hasNextPage)} task
            {approvalCount === 1 && !approvalsPage.hasNextPage ? "" : "s"} awaiting approval
          </span>
          <Link
            href="/approvals"
            className="ml-auto inline-flex shrink-0 items-center gap-0.5 rounded-sm font-medium text-amber-700 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/30 dark:text-amber-300"
          >
            Review
            <ArrowRightIcon className="size-3" aria-hidden />
          </Link>
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        {inbox.isPending ? (
          <div className="flex flex-col">
            {SKELETON_ROWS.map((row) => (
              <div
                key={row}
                className="flex items-center gap-2.5 border-b border-border/60 px-4 py-3 md:px-6"
              >
                <Skeleton className="size-5 shrink-0 rounded-full" />
                <div className="flex-1 space-y-1.5">
                  <Skeleton className="h-3 w-1/3" />
                  <Skeleton className="h-3 w-2/3" />
                </div>
                <Skeleton className="h-3 w-10" />
              </div>
            ))}
          </div>
        ) : inbox.isError && !inbox.data ? (
          <QueryError error={inbox.error} what="Inbox" className="m-6" />
        ) : items.length === 0 && !inboxPage.hasNextPage ? (
          <Empty className="m-6 flex-1 border">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <TrayIcon />
              </EmptyMedia>
              <EmptyTitle>
                {tab === "unread" ? "You're all caught up" : "Nothing here yet"}
              </EmptyTitle>
              <EmptyDescription>
                Assignments, mentions, state changes and agent questions land here.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <>
            {needsInput.length > 0 ? (
              <section>
                <div className="flex items-center gap-1.5 bg-amber-500/10 px-4 py-1.5 md:px-6">
                  <span className="size-1.5 rounded-full bg-amber-500" aria-hidden />
                  <h2 className="text-[0.6875rem] font-medium tracking-wide text-amber-700 uppercase dark:text-amber-300">
                    Needs input
                  </h2>
                </div>
                {needsInput.map((item) => (
                  <InboxRow key={item.id} item={item} setRead={setRead} />
                ))}
              </section>
            ) : null}

            {groups.map((group) => (
              <section key={group.key}>
                <SectionHeading>{group.label}</SectionHeading>
                {group.items.map((item) => (
                  <InboxRow key={item.id} item={item} setRead={setRead} />
                ))}
              </section>
            ))}
            <Continuation
              query={inbox}
              label="inbox items"
              loadedCount={items.length}
              className="border-t px-4 py-2 md:px-6"
            />
          </>
        )}
      </div>
    </div>
  )
}

export { InboxView }

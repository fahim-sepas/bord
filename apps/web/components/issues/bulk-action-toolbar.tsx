"use client"

import type { Issue, IssueState, Priority, User } from "@bord/contracts"
import {
  ArchiveIcon,
  CaretDownIcon,
  CopyIcon,
  UserCircleDashedIcon,
  XIcon,
} from "@phosphor-icons/react"
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@ui-sdk/react/menu"
import * as React from "react"

import { UserAvatar } from "@/components/common/actor"
import { PriorityIcon } from "@/components/common/priority-icon"
import { StateIcon } from "@/components/common/state-icon"
import {
  Toolbar,
  ToolbarButton,
  ToolbarGroup,
  ToolbarSeparator,
} from "@/components/ui/toolbar"
import { toast } from "@/components/ui/toast"
import { buildMultiIssueBrief } from "@/lib/agent-brief"
import { copyText } from "@/lib/clipboard"
import { ISSUE_STATES, PRIORITIES, PRIORITY_LABEL, STATE_LABEL } from "@/lib/meta"
import { useBulkArchiveIssues, useBulkUpdateIssues } from "@/lib/queries"

const MENU_CONTENT_CLASS =
  "z-50 max-h-72 min-w-44 overflow-y-auto rounded-lg bg-popover p-1 text-xs text-popover-foreground shadow-md ring-1 ring-foreground/10"
const MENU_ITEM_CLASS =
  "flex min-h-7 cursor-default items-center gap-2 rounded-md px-2 py-1 outline-none data-highlighted:bg-accent data-highlighted:text-accent-foreground [&_svg]:size-3.5"

export function BulkActionToolbar({
  selected,
  users,
  onClear,
}: {
  selected: Issue[]
  users: User[]
  onClear: () => void
}) {
  const bulkUpdate = useBulkUpdateIssues()
  const bulkArchive = useBulkArchiveIssues()
  const busy = bulkUpdate.isPending || bulkArchive.isPending

  if (selected.length === 0) return null

  const applyPatch = (patch: { state?: IssueState; priority?: Priority; assigneeUserId?: string | null }, label: string) => {
    bulkUpdate.mutate(
      { issues: selected, patch },
      {
        onSuccess: ({ succeeded, failed }) => {
          if (failed.length === 0) {
            toast.success(`${label} on ${succeeded.length} issue${succeeded.length === 1 ? "" : "s"}`)
            onClear()
          } else {
            toast.error(`Updated ${succeeded.length}, ${failed.length} failed`)
          }
        },
      }
    )
  }

  const archiveSelected = () => {
    bulkArchive.mutate(
      { issues: selected, archived: true },
      {
        onSuccess: ({ succeeded, failed }) => {
          if (failed.length === 0) {
            toast.success(`Archived ${succeeded.length} issue${succeeded.length === 1 ? "" : "s"}`)
            onClear()
          } else {
            toast.error(`Archived ${succeeded.length}, ${failed.length} failed`)
          }
        },
      }
    )
  }

  const copyBrief = () => {
    void copyText(buildMultiIssueBrief(selected)).then((copied) => {
      if (copied)
        toast.success(`Copied agent brief for ${selected.length} issues`)
      else toast.error("Couldn't copy to the clipboard")
    })
  }

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-5 z-40 flex justify-center px-4">
      <div className="pointer-events-auto animate-in duration-150 fade-in slide-in-from-bottom-2">
        <Toolbar aria-label={`Bulk actions for ${selected.length} selected issues`} disabled={busy}>
          <span className="px-2 font-mono text-xs font-semibold tabular-nums">
            {selected.length} selected
          </span>
          <ToolbarSeparator />
          <ToolbarGroup aria-label="Change fields">
            <Menu
              onAction={(value) => {
                const state = value as IssueState
                applyPatch({ state }, `Moved to ${STATE_LABEL[state]}`)
              }}
            >
              <ToolbarButton render={<MenuTrigger />}>
                <StateIcon state="in_progress" />
                State
                <CaretDownIcon className="size-3 text-muted-foreground" />
              </ToolbarButton>
              <MenuContent side="top" sideOffset={8} className={MENU_CONTENT_CLASS}>
                {ISSUE_STATES.map((state) => (
                  <MenuItem key={state} value={state} label={STATE_LABEL[state]} className={MENU_ITEM_CLASS}>
                    <StateIcon state={state} />
                    {STATE_LABEL[state]}
                  </MenuItem>
                ))}
              </MenuContent>
            </Menu>

            <Menu
              onAction={(value) => {
                const priority = value as Priority
                applyPatch({ priority }, `Set priority to ${PRIORITY_LABEL[priority]}`)
              }}
            >
              <ToolbarButton render={<MenuTrigger />}>
                <PriorityIcon priority="high" />
                Priority
                <CaretDownIcon className="size-3 text-muted-foreground" />
              </ToolbarButton>
              <MenuContent side="top" sideOffset={8} className={MENU_CONTENT_CLASS}>
                {PRIORITIES.map((priority) => (
                  <MenuItem
                    key={priority}
                    value={priority}
                    label={PRIORITY_LABEL[priority]}
                    className={MENU_ITEM_CLASS}
                  >
                    <PriorityIcon priority={priority} />
                    {PRIORITY_LABEL[priority]}
                  </MenuItem>
                ))}
              </MenuContent>
            </Menu>

            <Menu
              onAction={(value) => {
                const assigneeUserId = value === "__none" ? null : value
                const name =
                  assigneeUserId === null
                    ? "Unassigned"
                    : users.find((u) => u.id === assigneeUserId)?.displayName ?? "assignee"
                applyPatch({ assigneeUserId }, `Assigned to ${name}`)
              }}
            >
              <ToolbarButton render={<MenuTrigger />}>
                <UserCircleDashedIcon />
                Assignee
                <CaretDownIcon className="size-3 text-muted-foreground" />
              </ToolbarButton>
              <MenuContent side="top" sideOffset={8} className={MENU_CONTENT_CLASS}>
                <MenuItem value="__none" label="Unassigned" className={MENU_ITEM_CLASS}>
                  <UserCircleDashedIcon className="text-muted-foreground" />
                  Unassigned
                </MenuItem>
                {users
                  .filter((u) => !u.deactivatedAt)
                  .map((user) => (
                    <MenuItem
                      key={user.id}
                      value={user.id}
                      label={user.displayName}
                      className={MENU_ITEM_CLASS}
                    >
                      <UserAvatar user={user} size="xs" />
                      {user.displayName}
                    </MenuItem>
                  ))}
              </MenuContent>
            </Menu>
          </ToolbarGroup>

          <ToolbarSeparator />

          <ToolbarButton onClick={copyBrief}>
            <CopyIcon />
            Agent brief
          </ToolbarButton>

          <ToolbarButton
            onClick={archiveSelected}
            className="text-destructive hover:bg-destructive/10 hover:text-destructive"
            data-agent-confirm={`Archives ${selected.length} selected issues`}
          >
            <ArchiveIcon />
            Archive
          </ToolbarButton>

          <ToolbarSeparator />

          <ToolbarButton aria-label="Clear selection" onClick={onClear}>
            <XIcon />
          </ToolbarButton>
        </Toolbar>
      </div>
    </div>
  )
}

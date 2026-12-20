"use client"

import {
  CaretUpDownIcon,
  CrosshairIcon,
  FunnelIcon,
  GearIcon,
  MoonIcon,
  PlusIcon,
  PulseIcon,
  RobotIcon,
  RowsIcon,
  SealCheckIcon,
  SignOutIcon,
  SquaresFourIcon,
  SunIcon,
  TrashIcon,
  TrayIcon,
  UserCircleIcon,
} from "@phosphor-icons/react"
import { usePreference } from "@ui-sdk/react/preferences"
import Link from "next/link"
import { usePathname, useSearchParams } from "next/navigation"
import { useTheme } from "next-themes"
import * as React from "react"

import { UserAvatar } from "@/components/common/actor"
import { ProjectMark } from "@/components/issue/pickers"
import { useAppCommands } from "@/components/shell/app-commands"
import { Badge } from "@/components/ui/badge"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupAction,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSkeleton,
  SidebarRail,
} from "@/components/ui/sidebar"
import { toast } from "@/components/ui/toast"
import { errorMessage, isNotImplemented } from "@/lib/api"
import { useAuthConfig, useSignOut } from "@/lib/auth"
import { countWithMore } from "@/lib/pagination"
import { densityPreference } from "@/lib/preferences"
import {
  useApprovals,
  useDeleteSavedView,
  useInbox,
  useMe,
  useProjects,
  usePulseSummary,
  useSavedViews,
} from "@/lib/queries"

function NavLink({
  href,
  active,
  icon,
  children,
  badge,
}: {
  href: string
  active: boolean
  icon: React.ReactNode
  children: React.ReactNode
  badge?: React.ReactNode
}) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        render={<Link href={href} aria-current={active ? "page" : undefined} />}
        isActive={active}
        tooltip={typeof children === "string" ? children : undefined}
      >
        {icon}
        <span className="truncate">{children}</span>
      </SidebarMenuButton>
      {badge}
    </SidebarMenuItem>
  )
}

export function AppSidebar() {
  const pathname = usePathname()
  const search = useSearchParams()
  const { openNewProject } = useAppCommands()
  const { data: me } = useMe()
  const { data: projects, isPending: projectsPending } = useProjects()
  const views = useSavedViews()
  const inbox = useInbox(true)
  const approvals = useApprovals()
  const pulse = usePulseSummary()
  const deleteView = useDeleteSavedView()
  const unread = inbox.data?.length ?? 0
  const unreadPartial = inbox.hasNextPage
  const pendingApprovals = approvals.data?.length ?? 0
  const approvalsPartial = approvals.hasNextPage
  const focusCount = pulse.data?.attentionCount ?? 0
  const activeLeases = pulse.data?.summary.activeLeases ?? 0
  const isAdmin = me?.user.role === "admin"
  const layout = search.get("layout")

  return (
    <Sidebar collapsible="icon" variant="sidebar">
      <SidebarHeader>
        <UserMenu />
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <SidebarMenu>
            <NavLink
              href="/focus"
              active={pathname === "/focus"}
              icon={<CrosshairIcon />}
              badge={
                focusCount > 0 ? (
                  <SidebarMenuBadge
                    aria-label={`${focusCount} waiting on your decision`}
                    className="bg-amber-500/15 text-amber-700 dark:text-amber-300"
                  >
                    {focusCount > 99 ? "99+" : focusCount}
                  </SidebarMenuBadge>
                ) : null
              }
            >
              Focus Mode
            </NavLink>
            <NavLink
              href="/agents"
              active={pathname === "/agents"}
              icon={<RobotIcon />}
              badge={
                activeLeases > 0 ? (
                  <SidebarMenuBadge
                    aria-label={`${activeLeases} active agent leases`}
                    className="bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                  >
                    {activeLeases}
                  </SidebarMenuBadge>
                ) : null
              }
            >
              Agent Fleet
            </NavLink>
            <NavLink
              href="/inbox"
              active={pathname === "/inbox"}
              icon={<TrayIcon />}
              badge={
                unread > 0 ? (
                  <SidebarMenuBadge
                    aria-label={
                      unreadPartial
                        ? `${unread} or more unread; more may exist`
                        : `${unread} unread`
                    }
                    title={
                      unreadPartial
                        ? `${unread}+ unread loaded; more may exist`
                        : undefined
                    }
                  >
                    {unread > 99 ? "99+" : countWithMore(unread, unreadPartial)}
                  </SidebarMenuBadge>
                ) : null
              }
            >
              Inbox
            </NavLink>
            <NavLink
              href="/approvals"
              active={pathname === "/approvals"}
              icon={<SealCheckIcon />}
              badge={
                pendingApprovals > 0 ? (
                  <SidebarMenuBadge
                    aria-label={
                      approvalsPartial
                        ? `${pendingApprovals} or more waiting for approval; more may exist`
                        : `${pendingApprovals} waiting for approval`
                    }
                    title={
                      approvalsPartial
                        ? `${pendingApprovals}+ approvals loaded; more may exist`
                        : undefined
                    }
                  >
                    {pendingApprovals > 99
                      ? "99+"
                      : countWithMore(pendingApprovals, approvalsPartial)}
                  </SidebarMenuBadge>
                ) : null
              }
            >
              Approvals
            </NavLink>
            <NavLink href="/my-issues" active={pathname === "/my-issues"} icon={<UserCircleIcon />}>
              My issues
            </NavLink>
            <NavLink href="/" active={pathname === "/"} icon={<SquaresFourIcon />}>
              All issues
            </NavLink>
            <NavLink href="/activity" active={pathname === "/activity"} icon={<PulseIcon />}>
              Activity
            </NavLink>
          </SidebarMenu>
        </SidebarGroup>

        <SidebarGroup>
          <SidebarGroupLabel>Projects</SidebarGroupLabel>
          {isAdmin ? (
            <SidebarGroupAction aria-label="New project" title="New project" onClick={openNewProject}>
              <PlusIcon />
            </SidebarGroupAction>
          ) : null}
          <SidebarGroupContent>
            <SidebarMenu>
              {projectsPending
                ? [0, 1].map((n) => (
                    <SidebarMenuItem key={n}>
                      <SidebarMenuSkeleton showIcon />
                    </SidebarMenuItem>
                  ))
                : projects?.map((project) => {
                    const href = `/projects/${project.key}`
                    return (
                      <NavLink
                        key={project.id}
                        href={layout === "board" && pathname === href ? `${href}?layout=board` : href}
                        active={pathname === href}
                        icon={<ProjectMark projectKey={project.key} />}
                      >
                        {project.name}
                      </NavLink>
                    )
                  })}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>

        <SidebarGroup>
          <SidebarGroupLabel>Views</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              {views.isError ? (
                <SidebarMenuItem>
                  <p className="px-2 py-1 text-[0.6875rem] text-muted-foreground group-data-[collapsible=icon]:hidden">
                    {isNotImplemented(views.error)
                      ? "Saved views are coming soon."
                      : "Couldn't load views."}
                  </p>
                </SidebarMenuItem>
              ) : views.data?.length === 0 ? (
                <SidebarMenuItem>
                  <p className="px-2 py-1 text-[0.6875rem] text-muted-foreground group-data-[collapsible=icon]:hidden">
                    Filter a list, then “Save view”.
                  </p>
                </SidebarMenuItem>
              ) : (
                views.data?.map((view) => (
                  <SidebarMenuItem key={view.id}>
                    <SidebarMenuButton
                      render={<Link href={`/views/${view.id}`} />}
                      isActive={pathname === `/views/${view.id}`}
                      tooltip={view.name}
                    >
                      <FunnelIcon />
                      <span className="truncate">{view.name}</span>
                    </SidebarMenuButton>
                    <SidebarMenuAction
                      showOnHover
                      aria-label={`Delete view ${view.name}`}
                      onClick={() =>
                        deleteView.mutate(view.id, {
                          onSuccess: () => toast.success(`Deleted “${view.name}”`),
                          onError: (e) => toast.error(errorMessage(e)),
                        })
                      }
                    >
                      <TrashIcon />
                    </SidebarMenuAction>
                  </SidebarMenuItem>
                ))
              )}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          <NavLink href="/settings" active={pathname.startsWith("/settings")} icon={<GearIcon />}>
            Settings
          </NavLink>
        </SidebarMenu>
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  )
}

function UserMenu() {
  const { data: me } = useMe()
  const { resolvedTheme, setTheme } = useTheme()
  const { value: density } = usePreference(densityPreference)
  const signOut = useSignOut()
  const { data: authConfig } = useAuthConfig()
  const user = me?.user

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<SidebarMenuButton size="lg" aria-label="Account menu" />}
          >
            <span
              aria-hidden
              className="flex size-7 shrink-0 items-center justify-center rounded-md bg-foreground text-sm font-semibold text-background"
            >
              b
            </span>
            <span className="flex min-w-0 flex-1 flex-col text-left leading-tight">
              <span className="truncate text-sm font-semibold">bord</span>
              <span className="truncate text-[0.6875rem] text-muted-foreground">
                {user ? `${user.displayName} · ${user.role}` : "…"}
              </span>
            </span>
            <CaretUpDownIcon className="ml-auto text-muted-foreground" />
          </DropdownMenuTrigger>
          <DropdownMenuContent className="w-60" align="start">
            {user ? (
              <DropdownMenuGroup>
                <DropdownMenuLabel className="flex items-center gap-2 text-foreground">
                  <UserAvatar user={user} size="default" />
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate font-medium">{user.displayName}</span>
                    <span className="truncate text-muted-foreground">@{user.username}</span>
                  </span>
                  <Badge variant="outline" className="ml-auto">
                    {user.role}
                  </Badge>
                </DropdownMenuLabel>
              </DropdownMenuGroup>
            ) : null}
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => setTheme(resolvedTheme === "dark" ? "light" : "dark")}>
              {resolvedTheme === "dark" ? <SunIcon /> : <MoonIcon />}
              {resolvedTheme === "dark" ? "Light mode" : "Dark mode"}
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() =>
                densityPreference.set(density === "compact" ? "comfortable" : "compact")
              }
            >
              <RowsIcon />
              {density === "compact" ? "Comfortable density" : "Compact density"}
            </DropdownMenuItem>
            <DropdownMenuItem render={<Link href="/settings/account" />}>
              <UserCircleIcon />
              Account
            </DropdownMenuItem>
            <DropdownMenuItem render={<Link href="/settings/agent-keys" />}>
              <GearIcon />
              Agent keys
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => void signOut()}>
              <SignOutIcon />
              {authConfig?.provider === "mock" ? "Switch user" : "Sign out"}
              {authConfig?.provider === "mock" ? (
                <span className="ml-auto rounded-sm bg-amber-500/15 px-1 text-[0.5625rem] font-semibold text-amber-700 uppercase dark:text-amber-300">
                  dev
                </span>
              ) : null}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  )
}

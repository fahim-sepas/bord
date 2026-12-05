"use client"

import type { ActorRef, User } from "@bord/contracts"
import { GearSixIcon, RobotIcon } from "@phosphor-icons/react"
import { cn } from "cn"

import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar"

type Size = "xs" | "sm" | "default"

const SIZE: Record<Size, string> = {
  xs: "size-4 text-[0.5rem]",
  sm: "size-5 text-[0.5625rem]",
  default: "size-6 text-[0.625rem]",
}

const HUES = [
  "bg-rose-500/20 text-rose-700 dark:text-rose-300",
  "bg-amber-500/20 text-amber-700 dark:text-amber-300",
  "bg-emerald-500/20 text-emerald-700 dark:text-emerald-300",
  "bg-sky-500/20 text-sky-700 dark:text-sky-300",
  "bg-indigo-500/20 text-indigo-700 dark:text-indigo-300",
  "bg-fuchsia-500/20 text-fuchsia-700 dark:text-fuchsia-300",
]

function hue(seed: string) {
  let h = 0
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return HUES[h % HUES.length]
}

function initials(name: string) {
  const parts = name.trim().split(/\s+/)
  return ((parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? "")).toUpperCase() || "?"
}

/** A person's avatar. */
function UserAvatar({
  user,
  size = "default",
  className,
}: {
  user: Pick<User, "username" | "displayName"> & { avatarUrl?: string | null }
  size?: Size
  className?: string
}) {
  return (
    <Avatar className={cn(SIZE[size], "after:hidden", className)} aria-hidden>
      {user.avatarUrl ? <AvatarImage src={user.avatarUrl} alt="" /> : null}
      <AvatarFallback className={cn("font-medium", hue(user.username), "text-[length:inherit]")}>
        {initials(user.displayName || user.username)}
      </AvatarFallback>
    </Avatar>
  )
}

/** An agent's avatar: a robot on violet, with its owner's initials in the corner. */
function AgentAvatar({
  ownerName,
  size = "default",
  className,
}: {
  ownerName: string
  size?: Size
  className?: string
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center rounded-md bg-violet-500/15 text-violet-700 ring-1 ring-violet-500/40 dark:text-violet-300",
        SIZE[size],
        className
      )}
    >
      <RobotIcon weight="duotone" className="size-[70%]" />
      {size !== "xs" ? (
        <span className="absolute -right-1 -bottom-1 rounded-full bg-background px-px text-[0.45rem] leading-none font-semibold text-muted-foreground ring-1 ring-border">
          {initials(ownerName)}
        </span>
      ) : null}
    </span>
  )
}

function ActorAvatar({
  actor,
  size = "default",
  className,
}: {
  actor: ActorRef | null
  size?: Size
  className?: string
}) {
  if (!actor) {
    return (
      <span
        aria-hidden
        className={cn("inline-flex shrink-0 rounded-full bg-muted", SIZE[size], className)}
      />
    )
  }
  if (actor.kind === "agent") {
    return <AgentAvatar ownerName={actor.ownerUsername} size={size} className={className} />
  }
  if (actor.kind === "system") {
    return (
      <span
        aria-hidden
        className={cn(
          "inline-flex shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground ring-1 ring-border",
          SIZE[size],
          className
        )}
      >
        <GearSixIcon weight="duotone" className="size-[70%]" />
      </span>
    )
  }
  return (
    <UserAvatar
      user={{ username: actor.username, displayName: actor.displayName }}
      size={size}
      className={className}
    />
  )
}

/** "Alice" for a person; "claude via ronin" with an agent tag for an agent. */
function ActorName({
  actor,
  fallback = "System",
  className,
}: {
  actor: ActorRef | null
  fallback?: string
  className?: string
}) {
  if (!actor) return <span className={cn("text-muted-foreground", className)}>{fallback}</span>
  if (actor.kind === "agent") {
    return (
      <span className={cn("inline-flex items-baseline gap-1", className)}>
        <span className="font-medium text-violet-700 dark:text-violet-300">{actor.agentName}</span>
        <span className="text-muted-foreground">via {actor.ownerUsername}</span>
        <AgentTag />
      </span>
    )
  }
  if (actor.kind === "system") {
    return <span className={cn("font-medium text-muted-foreground", className)}>{actor.displayName}</span>
  }
  return <span className={cn("font-medium", className)}>{actor.displayName}</span>
}

function AgentTag({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex h-4 items-center self-center rounded-sm bg-violet-500/15 px-1 text-[0.5625rem] font-semibold tracking-wide text-violet-700 uppercase dark:text-violet-300",
        className
      )}
    >
      agent
    </span>
  )
}

/** Plain text for an actor, for titles and aria labels. */
function actorText(actor: ActorRef | null, fallback = "System") {
  if (!actor) return fallback
  return actor.kind === "agent" ? `${actor.agentName} via ${actor.ownerUsername} (agent)` : actor.displayName
}

export { ActorAvatar, ActorName, AgentAvatar, AgentTag, UserAvatar, actorText }

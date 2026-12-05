import { HourglassMediumIcon, WarningCircleIcon } from "@phosphor-icons/react/dist/ssr"
import { cn } from "cn"

import { errorMessage, isNotImplemented } from "@/lib/api"

/**
 * What a panel shows when its request failed. A 501 means the api hasn't
 * shipped the route yet: say so calmly instead of looking broken.
 */
function QueryError({
  error,
  what,
  className,
  compact,
}: {
  error: unknown
  what: string
  className?: string
  compact?: boolean
}) {
  const pending = isNotImplemented(error)
  const Icon = pending ? HourglassMediumIcon : WarningCircleIcon
  return (
    <div
      role={pending ? "status" : "alert"}
      className={cn(
        "flex items-start gap-2 rounded-lg border border-dashed px-3 py-2.5 text-xs text-muted-foreground",
        compact ? "py-2" : "py-3",
        !pending && "border-destructive/40 text-destructive",
        className
      )}
    >
      <Icon className="mt-px size-3.5 shrink-0" aria-hidden />
      <div className="min-w-0">
        <p className="font-medium text-foreground/80">
          {pending ? `${what} — coming soon` : `Couldn't load ${what.toLowerCase()}`}
        </p>
        {!compact || !pending ? (
          <p>{pending ? "The server doesn't support this yet." : errorMessage(error)}</p>
        ) : null}
      </div>
    </div>
  )
}

export { QueryError }

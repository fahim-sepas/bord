"use client"

import { DEFAULT_LEASE_SECONDS } from "@bord/contracts"
import { cn } from "cn"
import * as React from "react"

import { Meter, MeterIndicator, MeterTrack } from "@/components/ui/meter"

const DEFAULT_LEASE_MS = DEFAULT_LEASE_SECONDS * 1000

/**
 * Isolated 1-second ticking lease gauge so live countdowns never re-render
 * parent task lists or fleet dashboards.
 */
export function LeaseMeter({
  until,
  renewedAt,
  compact = false,
  className,
}: {
  until: string
  renewedAt?: string
  compact?: boolean
  className?: string
}) {
  const [now, setNow] = React.useState(() => Date.now())

  React.useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [])

  const target = Date.parse(until)
  const duration = renewedAt ? target - Date.parse(renewedAt) : DEFAULT_LEASE_MS
  const leftMs = Number.isFinite(target) ? target - now : 0
  const expired = leftMs <= 0
  const seconds = Math.max(0, Math.ceil(leftMs / 1000))
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  const label = expired
    ? "lease expired"
    : minutes > 0
      ? `${minutes}m ${rest}s left`
      : `${rest}s left`
  const pct = expired ? 0 : Math.min(100, Math.max(4, (leftMs / (duration > 0 ? duration : DEFAULT_LEASE_MS)) * 100))
  const tone = expired
    ? "bg-destructive"
    : leftMs < 60_000
      ? "bg-amber-500"
      : "bg-emerald-500"

  return (
    <div className={cn("inline-flex items-center gap-1.5", className)}>
      {!compact ? (
        <Meter
          value={Math.round(pct)}
          min={0}
          max={100}
          aria-label={`Lease time remaining: ${label}`}
          className="w-14 gap-0"
        >
          <MeterTrack className="h-1">
            <MeterIndicator className={tone} />
          </MeterTrack>
        </Meter>
      ) : null}
      <span
        className={cn(
          "text-[0.6875rem] whitespace-nowrap tabular-nums",
          expired
            ? "font-medium text-destructive"
            : leftMs < 60_000
              ? "font-medium text-amber-600 dark:text-amber-400"
              : "text-muted-foreground"
        )}
      >
        {label}
      </span>
    </div>
  )
}

import type { Priority } from "@bord/contracts"
import { cn } from "cn"

import { PRIORITY_LABEL } from "@/lib/meta"

const BARS: Record<Priority, number> = { urgent: 3, high: 3, medium: 2, low: 1, none: 0 }

function PriorityIcon({
  priority,
  className,
  title,
}: {
  priority: Priority
  className?: string
  title?: boolean
}) {
  const a11y = title
    ? { role: "img" as const, "aria-label": PRIORITY_LABEL[priority] }
    : { "aria-hidden": true as const }
  if (priority === "urgent") {
    return (
      <svg viewBox="0 0 14 14" className={cn("size-3.5 shrink-0 text-orange-500", className)} {...a11y}>
        <rect x="1" y="1" width="12" height="12" rx="3" fill="currentColor" />
        <path d="M7 3.8v4" stroke="var(--background)" strokeWidth="1.6" strokeLinecap="round" />
        <circle cx="7" cy="10.2" r="0.95" fill="var(--background)" />
      </svg>
    )
  }
  if (priority === "none") {
    return (
      <svg viewBox="0 0 14 14" className={cn("size-3.5 shrink-0 text-muted-foreground", className)} {...a11y}>
        {[2.5, 6, 9.5].map((x) => (
          <rect key={x} x={x - 0.9} y="6.2" width="1.8" height="1.6" rx="0.5" fill="currentColor" />
        ))}
      </svg>
    )
  }
  const lit = BARS[priority]
  return (
    <svg viewBox="0 0 14 14" className={cn("size-3.5 shrink-0 text-foreground/80", className)} {...a11y}>
      {[0, 1, 2].map((i) => (
        <rect
          key={i}
          x={1.5 + i * 4}
          y={9 - i * 3}
          width="3"
          height={3.5 + i * 3}
          rx="0.8"
          fill="currentColor"
          opacity={i < lit ? 1 : 0.25}
        />
      ))}
    </svg>
  )
}

export { PriorityIcon }

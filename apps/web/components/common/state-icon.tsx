import type { IssueState } from "@bord/contracts"
import { cn } from "cn"

import { STATE_COLOR, STATE_LABEL } from "@/lib/meta"

const PROGRESS: Record<IssueState, number> = {
  backlog: 0,
  todo: 0,
  in_progress: 0.5,
  in_review: 0.75,
  done: 1,
  canceled: 1,
}

/** Linear-style ring: dashed for backlog, filled pie for progress, check/cross when closed. */
function StateIcon({
  state,
  className,
  title,
}: {
  state: IssueState
  className?: string
  title?: boolean
}) {
  const progress = PROGRESS[state]
  const r = 3.5
  const circumference = 2 * Math.PI * r
  return (
    <svg
      viewBox="0 0 14 14"
      className={cn("size-3.5 shrink-0", STATE_COLOR[state], className)}
      role={title ? "img" : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title ? STATE_LABEL[state] : undefined}
    >
      <circle
        cx="7"
        cy="7"
        r="6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeDasharray={state === "backlog" ? "1.4 1.6" : undefined}
      />
      {state === "done" ? (
        <>
          <circle cx="7" cy="7" r="6" fill="currentColor" />
          <path
            d="M4.4 7.2l1.8 1.8 3.4-3.6"
            fill="none"
            stroke="var(--background)"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      ) : state === "canceled" ? (
        <>
          <circle cx="7" cy="7" r="6" fill="currentColor" />
          <path
            d="M5 5l4 4M9 5l-4 4"
            stroke="var(--background)"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </>
      ) : progress > 0 ? (
        <circle
          cx="7"
          cy="7"
          r={r}
          fill="none"
          stroke="currentColor"
          strokeWidth={r * 2}
          strokeDasharray={`${circumference * progress} ${circumference}`}
          transform="rotate(-90 7 7)"
        />
      ) : null}
    </svg>
  )
}

export { StateIcon }

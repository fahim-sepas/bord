import { cn } from "cn"

import { splitLabel } from "@/lib/format"

const DOTS = [
  "bg-rose-500",
  "bg-amber-500",
  "bg-emerald-500",
  "bg-sky-500",
  "bg-indigo-500",
  "bg-fuchsia-500",
  "bg-teal-500",
]

function dot(key: string) {
  let h = 0
  for (const ch of key) h = (h * 33 + ch.charCodeAt(0)) >>> 0
  return DOTS[h % DOTS.length]
}

/** `type=bug` as a chip: colored by key, reads "type: bug". */
function LabelChip({
  label,
  className,
  children,
}: {
  label: string
  className?: string
  children?: React.ReactNode
}) {
  const [key, value] = splitLabel(label)
  return (
    <span
      className={cn(
        "inline-flex h-5 max-w-48 shrink-0 items-center gap-1 rounded-full border border-border px-1.5 text-[0.6875rem] text-foreground/80",
        className
      )}
      title={label}
    >
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", dot(key))} />
      <span className="truncate">
        <span className="text-muted-foreground">{key}:</span> {value}
      </span>
      {children}
    </span>
  )
}

export { LabelChip }

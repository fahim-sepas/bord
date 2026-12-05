const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" })
const dateFmt = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" })
const dateYearFmt = new Intl.DateTimeFormat("en", {
  month: "short",
  day: "numeric",
  year: "numeric",
})
const dateTimeFmt = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
})

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 365 * 24 * 3600],
  ["month", 30 * 24 * 3600],
  ["week", 7 * 24 * 3600],
  ["day", 24 * 3600],
  ["hour", 3600],
  ["minute", 60],
]

export function timeAgo(iso: string, now = Date.now()) {
  const seconds = (new Date(iso).getTime() - now) / 1000
  for (const [unit, size] of UNITS) {
    if (Math.abs(seconds) >= size) {
      return relative.format(Math.round(seconds / size), unit)
    }
  }
  return "just now"
}

/** Compact age for dense rows: `now`, `5m`, `3h`, `2d`, then a date. */
export function shortAgo(iso: string, now = Date.now()) {
  const seconds = (now - new Date(iso).getTime()) / 1000
  if (seconds < 60) return "now"
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`
  if (seconds < 7 * 86400) return `${Math.floor(seconds / 86400)}d`
  return shortDate(iso.slice(0, 10))
}

export function fullDateTime(iso: string) {
  return dateTimeFmt.format(new Date(iso))
}

/** `2026-12-31` → `Dec 31` (with the year when it isn't this year). */
export function shortDate(dateOnly: string) {
  const date = new Date(`${dateOnly}T00:00:00`)
  return date.getFullYear() === new Date().getFullYear()
    ? dateFmt.format(date)
    : dateYearFmt.format(date)
}

export function todayIso() {
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

export function isOverdue(dateOnly: string) {
  return dateOnly < todayIso()
}

/** `type=bug` → `["type", "bug"]`. */
export function splitLabel(label: string): [string, string] {
  const eq = label.indexOf("=")
  return eq === -1 ? [label, ""] : [label.slice(0, eq), label.slice(eq + 1)]
}

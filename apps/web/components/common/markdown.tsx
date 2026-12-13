import { cn } from "cn"
import Link from "next/link"
import ReactMarkdown, { type Components } from "react-markdown"
import remarkGfm from "remark-gfm"

const ISSUE_KEY = /\b([A-Z][A-Z0-9]{1,9}-[1-9][0-9]*)\b/g
const MENTION = /(^|\s)@([a-z][a-z0-9_-]{0,31})\b/g

/**
 * Prefixes that look like project keys but are really standards or technical
 * tokens (`UTF-8`, `SHA-256`, `RFC-9110`, …): never turn those into issue links.
 */
const NON_ISSUE_PREFIXES = new Set([
  "AES",
  "CVE",
  "CWE",
  "ES",
  "HTTP",
  "IP",
  "ISO",
  "MD",
  "RFC",
  "SEP",
  "SHA",
  "SQL",
  "TLS",
  "UTF",
  "WCAG",
])

/** Turns `API-12` into issue links and `@alice` into mention chips, outside code. */
function linkify(text: string): React.ReactNode[] {
  const parts: React.ReactNode[] = []
  const pattern = new RegExp(`${ISSUE_KEY.source}|${MENTION.source}`, "g")
  let last = 0
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0
    if (match[1]) {
      const prefix = match[1].slice(0, match[1].indexOf("-"))
      if (NON_ISSUE_PREFIXES.has(prefix)) continue
      parts.push(text.slice(last, index))
      parts.push(
        <Link key={index} href={`/issues/${match[1]}`} className="font-mono text-[0.92em] text-sky-700 hover:underline dark:text-sky-300">
          {match[1]}
        </Link>
      )
      last = index + match[0].length
    } else if (match[3]) {
      const lead = match[2] ?? ""
      parts.push(text.slice(last, index) + lead)
      parts.push(
        <span key={index} className="rounded-sm bg-sky-500/10 px-0.5 font-medium text-sky-700 dark:text-sky-300">
          @{match[3]}
        </span>
      )
      last = index + match[0].length
    }
  }
  parts.push(text.slice(last))
  return parts
}

function withLinks(children: React.ReactNode): React.ReactNode {
  if (typeof children === "string") return linkify(children)
  if (Array.isArray(children)) return children.map((c, i) => (typeof c === "string" ? <span key={i}>{linkify(c)}</span> : c))
  return children
}

const components: Components = {
  p: ({ children }) => <p>{withLinks(children)}</p>,
  li: ({ children, className }) => <li className={className}>{withLinks(children)}</li>,
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noreferrer noopener" className="text-sky-700 underline underline-offset-2 dark:text-sky-300">
      {children}
    </a>
  ),
  code: ({ className, children }) =>
    className ? (
      <code className={className}>{children}</code>
    ) : (
      <code className="rounded-sm bg-muted px-1 py-px font-mono text-[0.9em]">{children}</code>
    ),
  pre: ({ children }) => (
    <pre className="overflow-x-auto rounded-md border bg-muted/50 p-3 font-mono text-[0.75rem] leading-relaxed">
      {children}
    </pre>
  ),
  input: (props) => <input {...props} disabled className="mr-1.5 align-middle" />,
}

export function Markdown({ children, className }: { children: string; className?: string }) {
  return (
    <div
      className={cn(
        "space-y-2 text-sm leading-relaxed break-words",
        "[&_h1]:text-base [&_h1]:font-semibold [&_h2]:text-sm [&_h2]:font-semibold [&_h3]:font-semibold",
        "[&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5 [&_li]:my-0.5 [&_.contains-task-list]:list-none [&_.contains-task-list]:pl-1",
        "[&_blockquote]:border-l-2 [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground",
        "[&_table]:w-full [&_table]:text-xs [&_td]:border [&_td]:px-2 [&_td]:py-1 [&_th]:border [&_th]:px-2 [&_th]:py-1 [&_th]:text-left",
        "[&_hr]:my-3",
        className
      )}
    >
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {children}
      </ReactMarkdown>
    </div>
  )
}

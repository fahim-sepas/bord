import { type ActivityEntry, issueKey } from "@bord/contracts"
import { activity, issues, nextMessageId, projects, type Tx } from "@bord/db"
import { and, eq, sql } from "drizzle-orm"

type Input<T> = T extends ActivityEntry
  ? Omit<T, "id" | "at" | "project" | "issue"> & { id?: string; at?: string }
  : never
export type HistoryInput = Input<ActivityEntry>

/** Snapshot public activity in the same transaction as the originating write. */
export async function addHistory(
  tx: Tx,
  projectId: string,
  issueId: string | null,
  event: HistoryInput,
  deleted?: { key: string; number: number }
): Promise<string> {
  const context = deleted
    ? { ...deleted, title: null }
    : (
        await tx
          .select({ key: projects.key, number: issues.number, title: issues.title })
          .from(projects)
          .leftJoin(issues, and(eq(issues.projectId, projects.id), issueId ? eq(issues.id, issueId) : sql`false`))
          .where(eq(projects.id, projectId))
      )[0]
  if (!context || (issueId && context.number === null))
    throw new Error("Activity references an unknown project or issue")
  const id = event.id ?? (await nextMessageId(tx))
  const at = event.at ?? new Date().toISOString()
  const entry: ActivityEntry = {
    ...event,
    id,
    at,
    project: { id: projectId, key: context.key },
    issue:
      issueId && context.number !== null
        ? { id: issueId, key: issueKey(context.key, context.number), title: context.title }
        : null,
  }
  await tx
    .insert(activity)
    .values({ projectId, issueId, taskId: "task" in entry ? entry.task?.id : null, entry, createdAt: new Date(at) })
  return id
}

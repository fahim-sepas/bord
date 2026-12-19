import { attachments, issues, messages, tasks } from "@bord/db"
import { eq, or } from "drizzle-orm"
import { notFound } from "../http/errors.ts"
import type { Handlers } from "../http/router.ts"
import { canSeeProject } from "../services/projects.ts"

export const attachmentHandlers = {
  async downloadAttachment({ deps, actor, params }) {
    // Resolve the owner from the imported message, task or issue root.
    // The request never supplies an object key or project.
    const [row] = await deps.db
      .select({
        key: attachments.objectKey,
        name: attachments.name,
        projectId: messages.projectId,
        deleted: messages.deleted,
        issueId: messages.issueId,
        liveIssue: issues.id,
        taskId: messages.taskId,
        liveTask: tasks.id,
      })
      .from(attachments)
      .leftJoin(messages, eq(messages.id, attachments.messageId))
      .leftJoin(issues, eq(issues.id, messages.issueId))
      .leftJoin(tasks, eq(tasks.id, messages.taskId))
      .where(eq(attachments.id, params.attachment))
    if (!row || row.deleted || (row.issueId && !row.liveIssue) || (row.taskId && !row.liveTask)) {
      throw notFound("attachment")
    }
    let project = row.projectId
    if (!project) {
      const [root] = await deps.db
        .select({ project: issues.projectId })
        .from(attachments)
        .leftJoin(tasks, eq(tasks.id, attachments.messageId))
        .innerJoin(issues, or(eq(issues.id, tasks.issueId), eq(issues.boardThreadId, attachments.messageId)))
        .where(eq(attachments.id, params.attachment))
      project = root?.project ?? null
    }
    if (!project || !canSeeProject(actor, project)) throw notFound("attachment")
    const file = await deps.blobs.get(row.key)
    if (!file) throw notFound("attachment")
    const name = encodeURIComponent(row.name.replace(/[\\/\x00-\x1f]/g, "_")).replace(/'/g, "%27")
    return new Response(file.data, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename*=UTF-8''${name}`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    })
  },
} satisfies Handlers

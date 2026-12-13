/**
 * Outgoing webhooks (admin). The api keeps the configuration; the worker
 * delivers events from the event log to them, signed and retried.
 */
import { randomBytes } from "node:crypto"
import type { BordEventType, CreatedWebhook, ParsedBody, Webhook } from "@bord/contracts"
import { type Db, projects, type WebhookRow, webhooks } from "@bord/db"
import { asc, eq } from "drizzle-orm"
import type { Actor } from "../auth/types.ts"
import { badRequest, notFound } from "../http/errors.ts"
import { recordEvent } from "./derived-state.ts"
import { checkWebhookUrl } from "./webhook-url.ts"

export function toWebhook(row: WebhookRow): Webhook {
  return {
    id: row.id,
    url: row.url,
    events: row.events as BordEventType[],
    projectId: row.projectId,
    active: row.active,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

/** `whsec_` + 32 random bytes. */
export function generateWebhookSecret() {
  return `whsec_${randomBytes(32).toString("base64url")}`
}

async function checkProject(db: Db, projectId: string | null | undefined) {
  if (!projectId) return
  const [project] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId))
  if (!project) throw badRequest(`project ${projectId} doesn't exist`)
}

async function find(db: Db, id: string): Promise<WebhookRow> {
  const [row] = await db.select().from(webhooks).where(eq(webhooks.id, id))
  if (!row) throw notFound(`webhook ${id}`)
  return row
}

export async function listWebhooks(db: Db) {
  const rows = await db.select().from(webhooks).orderBy(asc(webhooks.createdAt), asc(webhooks.id))
  return { items: rows.map(toWebhook), nextCursor: null }
}

export async function getWebhook(db: Db, id: string) {
  return toWebhook(await find(db, id))
}

function assertSafeWebhookUrl(url: string) {
  const check = checkWebhookUrl(url)
  if (!check.ok) throw badRequest(check.reason)
}

export async function createWebhook(db: Db, actor: Actor, body: ParsedBody<"createWebhook">): Promise<CreatedWebhook> {
  assertSafeWebhookUrl(body.url)
  await checkProject(db, body.projectId)
  const secret = body.secret ?? generateWebhookSecret()
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(webhooks)
      .values({ url: body.url, secret, events: [...new Set(body.events)], projectId: body.projectId, active: body.active })
      .returning()
    await recordEvent(tx, { type: "webhook.changed", actor, projectId: row!.projectId, data: { webhookId: row!.id } })
    return { ...toWebhook(row!), secret }
  })
}

export async function updateWebhook(db: Db, actor: Actor, id: string, body: ParsedBody<"updateWebhook">) {
  await find(db, id)
  if (body.url !== undefined) assertSafeWebhookUrl(body.url)
  await checkProject(db, body.projectId)
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(webhooks)
      .set({
        ...(body.url !== undefined ? { url: body.url } : {}),
        ...(body.secret !== undefined ? { secret: body.secret } : {}),
        ...(body.events !== undefined ? { events: [...new Set(body.events)] } : {}),
        ...(body.projectId !== undefined ? { projectId: body.projectId } : {}),
        ...(body.active !== undefined ? { active: body.active } : {}),
        updatedAt: new Date(),
      })
      .where(eq(webhooks.id, id))
      .returning()
    await recordEvent(tx, { type: "webhook.changed", actor, projectId: row!.projectId, data: { webhookId: id } })
    return toWebhook(row!)
  })
}

export async function deleteWebhook(db: Db, actor: Actor, id: string) {
  const row = await find(db, id)
  await db.transaction(async (tx) => {
    await tx.delete(webhooks).where(eq(webhooks.id, id))
    await recordEvent(tx, { type: "webhook.changed", actor, projectId: row.projectId, data: { webhookId: id } })
  })
  return { ok: true as const }
}

import { z } from "zod"
import { Id, Timestamp } from "./common.ts"
import { BordEventType } from "./events.ts"

/** Outgoing webhooks: HMAC-SHA256 signed with `secret`, retried with backoff (worker). Admin only. */
export const Webhook = z.object({
  id: Id,
  url: z.url(),
  /** Event types delivered. Empty: all. */
  events: z.array(BordEventType),
  /** Restrict to one project. Null: all. */
  projectId: Id.nullable(),
  active: z.boolean(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
})
export type Webhook = z.infer<typeof Webhook>

export const CreateWebhook = z.object({
  url: z.url(),
  /** Write-only. Generated when omitted and returned once in `CreatedWebhook`. */
  secret: z.string().min(16).max(256).optional(),
  events: z.array(BordEventType).default([]),
  projectId: Id.nullable().default(null),
  active: z.boolean().default(true),
})
export type CreateWebhook = z.input<typeof CreateWebhook>

export const CreatedWebhook = Webhook.extend({ secret: z.string() })
export type CreatedWebhook = z.infer<typeof CreatedWebhook>

export const UpdateWebhook = z
  .object({
    url: z.url(),
    secret: z.string().min(16).max(256),
    events: z.array(BordEventType),
    projectId: Id.nullable(),
    active: z.boolean(),
  })
  .partial()
export type UpdateWebhook = z.infer<typeof UpdateWebhook>

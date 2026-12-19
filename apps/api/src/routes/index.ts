import { attachmentHandlers } from "./attachments.ts"
import type { Handlers } from "../http/router.ts"
import { activityHandlers } from "./activity.ts"
import { commentHandlers } from "./comments.ts"
import { eventHandlers } from "./events.ts"
import { identityHandlers } from "./identity.ts"
import { agentKeyHandlers } from "./agent-keys.ts"
import { inboxHandlers } from "./inbox.ts"
import { issueHandlers } from "./issues.ts"
import { metaHandlers } from "./meta.ts"
import { projectHandlers } from "./projects.ts"
import { pulseHandlers } from "./pulse.ts"
import { relationHandlers } from "./relations.ts"
import { timelineHandlers } from "./timeline.ts"
import { viewHandlers } from "./views.ts"
import { taskHandlers } from "./tasks.ts"
import { webhookHandlers } from "./webhooks.ts"

/**
 * Every implemented route. Anything in the contract that isn't here answers
 * 501. Each workstream adds its own file and spreads it in; keys can't
 * collide because each route name is owned by one workstream (see
 * docs/architecture.md, "Ownership map").
 */
export const handlers: Handlers = {
  ...metaHandlers,
  ...attachmentHandlers,
  ...identityHandlers,
  ...projectHandlers,
  ...pulseHandlers,
  ...issueHandlers,
  ...relationHandlers,
  ...commentHandlers,
  ...timelineHandlers,
  ...activityHandlers,
  ...viewHandlers,
  ...eventHandlers,
  ...taskHandlers,
  ...inboxHandlers,
  ...agentKeyHandlers,
  ...webhookHandlers,
}

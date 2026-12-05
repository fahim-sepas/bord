import type { Handlers } from "../http/router.ts"
import { identityHandlers } from "./identity.ts"
import { agentKeyHandlers } from "./agent-keys.ts"
import { inboxHandlers } from "./inbox.ts"
import { issueHandlers } from "./issues.ts"
import { metaHandlers } from "./meta.ts"
import { projectHandlers } from "./projects.ts"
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
  ...identityHandlers,
  ...projectHandlers,
  ...issueHandlers,
  ...taskHandlers,
  ...inboxHandlers,
  ...agentKeyHandlers,
  ...webhookHandlers,
}

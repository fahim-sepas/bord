/**
 * Dev seed: people, an agent key, two projects and some issues. Idempotent:
 * users are upserted, projects and issues are only created when missing.
 * Every seeded person can sign in with the password in BORD_SEED_PASSWORD
 * (default `bord-dev-password`); it is (re)set on each run.
 * Each run issues a fresh `claude` agent key for ronin (the plaintext can't be
 * recovered), prints it, and writes it to `.dev-agent-key` at the repo root.
 *
 *   pnpm db:migrate && pnpm db:seed
 */
import { writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import type { CreateIssue } from "@bord/contracts"
import { CreateIssue as CreateIssueSchema } from "@bord/contracts"
import { accounts, agentKeys, createDb, issues, type Db, projects, users, type UserRow } from "@bord/db"
import { hashPassword } from "better-auth/crypto"
import { and, count, eq, isNull } from "drizzle-orm"
import { generateAgentKey } from "./auth/agent-keys.ts"
import type { Actor } from "./auth/types.ts"
import { createBoardService } from "./board/index.ts"
import { loadConfig } from "./config.ts"
import { createIssue } from "./services/issues.ts"
import { createProject } from "./services/projects.ts"

const PEOPLE = [
  { username: "ronin", displayName: "Ronin", email: "ronin@bord.local", role: "admin" as const },
  { username: "alice", displayName: "Alice Martin", email: "alice@bord.local", role: "member" as const },
  { username: "bob", displayName: "Bob Chen", email: "bob@bord.local", role: "member" as const },
]

const PROJECTS = [
  { key: "API", name: "API", description: "The bord REST API, auth, and board integration." },
  { key: "WEB", name: "Web", description: "The Next.js web app: issue list, kanban, issue page, inbox." },
]

type SeedIssue = Omit<CreateIssue, "assigneeUserId"> & { assignee?: string; by: string }

const ISSUES: SeedIssue[] = [
  {
    project: "API", by: "ronin", assignee: "ronin", state: "in_progress", priority: "high", estimate: 5,
    title: "Exchange agent keys for short-lived JWTs",
    description: "Agents currently send their key on every request. The api should act as an OIDC issuer and exchange a key for a 15-minute JWT that board can verify too.\n\n- [ ] `/api/v1/auth/agent-token`\n- [ ] JWKS endpoint\n- [ ] board trusts our issuer",
    labels: ["type=feature", "area=auth"],
  },
  {
    project: "API", by: "alice", assignee: "alice", state: "todo", priority: "urgent", estimate: 3, dueDate: "2026-12-12",
    title: "Issue list times out with q= on large projects",
    description: "`GET /api/v1/issues?q=login` takes >10s once a project has ~50k issues. The tsvector index isn't used when combined with the label filter.",
    labels: ["type=bug", "area=search"],
  },
  {
    project: "API", by: "claude", assignee: "bob", state: "in_review", priority: "medium", estimate: 2,
    title: "Post issue edits into the board thread",
    description: "Every PATCH should post a compact event message (`state: todo → in_progress`) into the issue's thread so the thread is the one audit trail.",
    labels: ["type=feature", "area=timeline"],
  },
  {
    project: "API", by: "bob", state: "backlog", priority: "low",
    title: "Webhook delivery retries with exponential backoff",
    description: "Worker should retry failed deliveries (1m, 5m, 30m, 2h, 12h) and mark the webhook unhealthy after the last attempt.",
    labels: ["type=feature", "area=webhooks"],
  },
  {
    project: "API", by: "ronin", assignee: "ronin", state: "done", priority: "high", estimate: 1,
    title: "Mount board on Postgres",
    description: "`board({ backend: postgres() })` at `/api/board`, sharing our database.",
    labels: ["type=chore", "area=board"],
  },
  {
    project: "WEB", by: "alice", assignee: "alice", state: "in_progress", priority: "high", estimate: 8,
    title: "Kanban view per project",
    description: "Columns are issue states; drag to change state. Agents' tasks show as progress chips on cards.",
    labels: ["type=feature", "area=kanban"],
  },
  {
    project: "WEB", by: "claude", state: "todo", priority: "medium", estimate: 3,
    title: "Show a \"needs input\" badge when an agent asks a question",
    description: "When a task is blocked with a question, the issue row and page should show a badge and link to the question in the timeline.",
    labels: ["type=feature", "area=issue-page"],
  },
  {
    project: "WEB", by: "bob", assignee: "bob", state: "canceled", priority: "none",
    title: "Dark mode toggle in the header",
    description: "Superseded: the app follows the system theme via next-themes.",
    labels: ["type=feature", "area=theme"],
  },
]

async function upsertUsers(db: Db): Promise<Map<string, UserRow>> {
  for (const person of PEOPLE) {
    await db
      .insert(users)
      .values(person)
      .onConflictDoUpdate({ target: users.username, set: { displayName: person.displayName, role: person.role, email: person.email } })
  }
  const rows = await db.select().from(users)
  return new Map(rows.map((u) => [u.username, u]))
}

/** better-auth's email-and-password account: provider `credential`, account id = user id. */
async function setPassword(db: Db, user: UserRow, password: string) {
  const hash = await hashPassword(password)
  await db
    .insert(accounts)
    .values({ userId: user.id, accountId: user.id, providerId: "credential", password: hash })
    .onConflictDoUpdate({ target: [accounts.providerId, accounts.accountId], set: { password: hash } })
}

async function freshAgentKey(db: Db, owner: UserRow, name: string) {
  await db
    .update(agentKeys)
    .set({ revokedAt: new Date() })
    .where(and(eq(agentKeys.ownerUserId, owner.id), eq(agentKeys.name, name), isNull(agentKeys.revokedAt)))
  const { key, prefix, hashedKey } = generateAgentKey()
  const [row] = await db.insert(agentKeys).values({ name, ownerUserId: owner.id, prefix, hashedKey }).returning()
  return { key, row: row! }
}

async function main() {
  if (process.env.NODE_ENV === "production") {
    throw new Error("db:seed is for development: it sets well-known passwords. Use `pnpm user` to create accounts.")
  }
  const config = loadConfig()
  const { db, close } = createDb(config.databaseUrl)
  const board = createBoardService(config, db)
  try {
    await board.backend.migrate()
    const people = await upsertUsers(db)
    const password = process.env.BORD_SEED_PASSWORD || "bord-dev-password"
    // Only the seeded people: never reset an account someone created.
    for (const { username } of PEOPLE) await setPassword(db, people.get(username)!, password)
    const ronin = people.get("ronin")!
    const { key, row: claudeKey } = await freshAgentKey(db, ronin, "claude")
    const claude: Actor = { kind: "agent", agentKeyId: claudeKey.id, agentName: "claude", owner: ronin, projectScope: null }
    const actorOf = (by: string): Actor => (by === "claude" ? claude : { kind: "user", user: people.get(by)! })

    for (const p of PROJECTS) {
      const [existing] = await db.select().from(projects).where(eq(projects.key, p.key))
      if (!existing) {
        await createProject({ db, board }, actorOf("ronin"), { ...p, requireAgentTaskApproval: false })
        console.log(`project ${p.key} created`)
      }
    }

    for (const p of PROJECTS) {
      const [project] = await db.select().from(projects).where(eq(projects.key, p.key))
      const [{ n }] = (await db.select({ n: count() }).from(issues).where(eq(issues.projectId, project!.id))) as [{ n: number }]
      if (n > 0) {
        console.log(`project ${p.key} already has ${n} issues; skipping`)
        continue
      }
      for (const { by, assignee, ...seed } of ISSUES.filter((i) => i.project === p.key)) {
        const input = CreateIssueSchema.parse({ ...seed, assigneeUserId: assignee ? people.get(assignee)!.id : null })
        const issue = await createIssue({ db, board }, actorOf(by), input)
        console.log(`  ${issue.key} [${issue.state}] ${issue.title} (by ${issue.createdBy.displayName})`)
      }
    }

    const keyFile = fileURLToPath(new URL("../../../.dev-agent-key", import.meta.url))
    writeFileSync(keyFile, `${key}\n`, { mode: 0o600 })
    console.log(`\nusers (password: ${password}):`)
    for (const u of people.values()) console.log(`  ${u.username.padEnd(6)} ${u.role.padEnd(6)} ${u.id}`)
    console.log(`\nagent key for "claude" (via ronin), shown once, also written to .dev-agent-key:\n  ${key}`)
    console.log(`\nsign in at http://localhost:3000/login as ronin / ${password}, or:`)
    console.log(`  curl -H "Authorization: Bearer $(cat .dev-agent-key)" localhost:${config.port}/api/v1/me`)
  } finally {
    await board.close()
    await close()
  }
}

await main()

import { projects, tasks, users } from "@bord/db"
import { eq, inArray, sql } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { expireLeases } from "../src/services/tasks.ts"
import { startApi, type TestApi } from "./harness.ts"

let api: TestApi
let admin: Awaited<ReturnType<TestApi["user"]>>
let person: Awaited<ReturnType<TestApi["user"]>>
let agentKey: string

const PROJECT_KEYS = ["TAT", "TAE", "TAR"]
const AGENT_NAME = "actorclock"

const personClient = () => api.as(person)
const agentClient = () => api.asAgent(agentKey)

async function taskRow(id: string) {
  const [row] = await api.db.select().from(tasks).where(eq(tasks.id, id))
  return row!
}

async function agentLastActive(project: string): Promise<string> {
  const pulse = await personClient().pulse.get({ project })
  const agent = pulse.agents.find(
    (entry) =>
      entry.actor.kind === "agent" && entry.actor.agentName === AGENT_NAME
  )
  expect(agent).toBeDefined()
  return agent!.lastActiveAt
}

beforeAll(async () => {
  api = await startApi()
  admin = await api.user("taskactoradmin", "admin")
  person = await api.user("taskactorperson")
  agentKey = await api.agentKey(admin, AGENT_NAME)
  await api
    .as(admin)
    .projects.create({ key: "TAT", name: "Task actor time renew" })
  await api
    .as(admin)
    .projects.create({ key: "TAE", name: "Task actor time expiry" })
  await api
    .as(admin)
    .projects.create({ key: "TAR", name: "Task actor time release" })
})

afterAll(async () => {
  await api?.db.delete(projects).where(inArray(projects.key, PROJECT_KEYS))
  await api?.db
    .delete(users)
    .where(inArray(users.username, ["taskactoradmin", "taskactorperson"]))
  await api?.stop()
})

describe("task actor time", () => {
  it("moves lastActorAt and agent activity forward on renew", async () => {
    const issue = await personClient().issues.create({
      project: "TAT",
      title: "Renew keeps actor active",
      state: "todo",
    })
    const { task } = await personClient().tasks.create(issue.id, {
      text: "Keep working",
    })
    const claimed = await agentClient().tasks.claim(task.id, { lease: 60 })
    expect(claimed.task.lastActor).toMatchObject({
      kind: "agent",
      agentName: AGENT_NAME,
    })
    expect(claimed.task.lastActorAt).toBeTruthy()

    const old = new Date(Date.now() - 60_000)
    await api.db.execute(sql`
      update bord.tasks
      set last_actor_at = ${old.toISOString()}::timestamptz,
          updated_at = ${old.toISOString()}::timestamptz
      where id = ${task.id}
    `)
    const before = await taskRow(task.id)
    expect(before.lastActorAt!.toISOString()).toBe(old.toISOString())

    const renewed = await agentClient().tasks.renew(task.id, {
      epoch: claimed.epoch,
      token: claimed.token,
      lease: 120,
    })
    const row = await taskRow(task.id)
    expect(row.lastActor).toMatchObject({
      kind: "agent",
      agentName: AGENT_NAME,
    })
    expect(row.lastActorAt!.getTime()).toBeGreaterThan(
      before.lastActorAt!.getTime()
    )
    expect(renewed.task.lastActorAt).toBe(row.lastActorAt!.toISOString())
    expect(renewed.task.updatedAt).toBe(row.updatedAt.toISOString())
    expect(await agentLastActive("TAT")).toBe(row.lastActorAt!.toISOString())
  })

  it("keeps lastActorAt and agent activity unchanged when a lease expires as updatedAt moves", async () => {
    const issue = await personClient().issues.create({
      project: "TAE",
      title: "Lapsed lease is not agent activity",
      state: "todo",
    })
    const { task } = await personClient().tasks.create(issue.id, {
      text: "Let the lease lapse",
    })
    const claimed = await agentClient().tasks.claim(task.id, { lease: 60 })
    const actorAt = claimed.task.lastActorAt!
    expect(actorAt).toBeTruthy()
    expect(await agentLastActive("TAE")).toBe(actorAt)

    const oldUpdated = new Date(Date.now() - 3_600_000)
    await api.db.execute(sql`
      update bord.tasks
      set claim_until = now() - interval '1 minute',
          updated_at = ${oldUpdated.toISOString()}::timestamptz
      where id = ${task.id}
    `)
    const beforeExpiry = await taskRow(task.id)
    expect(beforeExpiry.updatedAt.getTime()).toBe(oldUpdated.getTime())

    const expired = await expireLeases(api.db)
    expect(expired).toBeGreaterThanOrEqual(1)
    const row = await taskRow(task.id)
    expect(row.state).toBe("ready")
    expect(row.lastActor).toMatchObject({
      kind: "agent",
      agentName: AGENT_NAME,
    })
    expect(row.lastActorAt!.toISOString()).toBe(actorAt)
    expect(row.updatedAt.getTime()).toBeGreaterThan(
      beforeExpiry.updatedAt.getTime()
    )
    expect((await personClient().tasks.get(task.id)).lastActorAt).toBe(actorAt)
    expect(await agentLastActive("TAE")).toBe(actorAt)
    expect(await agentLastActive("TAE")).not.toBe(row.updatedAt.toISOString())
  })

  it("keeps lastActorAt and agent activity unchanged on automated dependent release as updatedAt moves", async () => {
    const issue = await personClient().issues.create({
      project: "TAR",
      title: "Automatic release is not agent activity",
      state: "todo",
    })
    const prerequisite = (
      await personClient().tasks.create(issue.id, { text: "First step" })
    ).task
    const dependent = (
      await agentClient().tasks.create(issue.id, {
        text: "After the first step",
        needs: [prerequisite.id],
      })
    ).task
    expect(dependent.state).toBe("waiting")
    expect(dependent.lastActor).toMatchObject({
      kind: "agent",
      agentName: AGENT_NAME,
    })
    const actorAt = dependent.lastActorAt
    expect(actorAt).toBeTruthy()

    const oldUpdated = new Date(Date.now() - 3_600_000)
    await api.db.execute(sql`
      update bord.tasks
      set updated_at = ${oldUpdated.toISOString()}::timestamptz
      where id = ${dependent.id}
    `)
    const beforeRelease = await taskRow(dependent.id)
    expect(beforeRelease.lastActorAt!.toISOString()).toBe(actorAt)
    expect(await agentLastActive("TAR")).toBe(actorAt)

    const claim = await personClient().tasks.claim(prerequisite.id)
    await personClient().tasks.complete(prerequisite.id, {
      epoch: claim.epoch,
      token: claim.token,
      result: "done",
    })
    const row = await taskRow(dependent.id)
    expect(row.state).toBe("ready")
    expect(row.lastActor).toMatchObject({
      kind: "agent",
      agentName: AGENT_NAME,
    })
    expect(row.lastActorAt!.toISOString()).toBe(actorAt)
    expect(row.updatedAt.getTime()).toBeGreaterThan(
      beforeRelease.updatedAt.getTime()
    )
    expect((await personClient().tasks.get(dependent.id)).lastActorAt).toBe(
      actorAt
    )
    expect(await agentLastActive("TAR")).toBe(actorAt)
    expect(await agentLastActive("TAR")).not.toBe(row.updatedAt.toISOString())
  })
})

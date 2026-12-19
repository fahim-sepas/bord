import { activity, attachments, eventLog, issues, messages, tasks, type UserRow } from "@bord/db"
import { eq, sql } from "drizzle-orm"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { S3Client } from "@aws-sdk/client-s3"
import { startApi, type TestApi } from "./harness.ts"

let api: TestApi
let owner: UserRow
let projectId: string

beforeAll(async () => {
  api = await startApi()
  owner = await api.user("atomic", "admin")
  projectId = (await api.as(owner).projects.create({ key: "ATOM", name: "Atomic writes" })).id
})

afterAll(async () => {
  await api?.stop()
})

it("takes the publication lock before allocating either stream position", async () => {
  const project = { id: projectId, key: "ATOM" }
  const entry = {
    id: "test",
    kind: "issue_created" as const,
    actor: null,
    project,
    issue: null,
    at: new Date().toISOString(),
  }
  const positions = () =>
    api.db.execute(sql`
    select (select last_value from bord.activity_position_seq) as activity,
           (select last_value from bord.event_log_id_seq) as events`)
  await api.db.transaction(async (first) => {
    await first.insert(eventLog).values({ type: "project.changed", projectId })
    const before = await positions()
    for (const stream of ["activity", "events"]) {
      const write = api.db.transaction(async (second) => {
        await second.execute(sql`set local lock_timeout='150ms'`)
        if (stream === "events") await second.insert(eventLog).values({ type: "project.changed", projectId })
        else await second.insert(activity).values({ entry, projectId })
      })
      await expect(write).rejects.toMatchObject({ cause: { code: "55P03" } })
      expect((await positions())[0]).toEqual(before[0])
    }
  })
})

it("binds proof to its holder and rechecks expiry after waiting for the issue lock", async () => {
  const client = api.as(owner)
  const issue = await client.issues.create({ project: "ATOM", title: "Locked issue" })
  const { task } = await client.tasks.create(issue.id, { text: "Wait for the lock" })
  const { epoch, token } = await client.tasks.claim(task.id)
  const other = await api.user("otherholder")
  await expect(api.as(other).tasks.renew(task.id, { epoch, token })).rejects.toMatchObject({ status: 409 })

  let result: Promise<unknown> | undefined
  await api.db.transaction(async (tx) => {
    await tx.select().from(issues).where(eq(issues.id, issue.id)).for("update")
    result = client.tasks.complete(task.id, { epoch, token, result: "too late" }).catch((error) => error)
    // Set the deadline only after the competing transaction has actually begun.
    await vi.waitFor(
      async () => {
        const [blocked] = await tx.execute(sql`select 1 from pg_stat_activity
        where pg_backend_pid() = any(pg_blocking_pids(pid)) limit 1`)
        expect(blocked).toBeDefined()
      },
      { interval: 10, timeout: 3000 }
    )
    await tx
      .update(tasks)
      .set({ claimUntil: sql`clock_timestamp()` })
      .where(eq(tasks.id, task.id))
  })
  expect(await result).toMatchObject({ status: 409 })
  expect((await client.tasks.get(task.id)).state).toBe("ready")
  expect((await client.tasks.claim(task.id)).epoch).toBeGreaterThan(epoch)
})

it("rolls back a claim and its derived edit when publishing the edit fails", async () => {
  const client = api.as(owner)
  const issue = await client.issues.create({ project: "ATOM", title: "Atomic claim", state: "todo" })
  const { task } = await client.tasks.create(issue.key, { text: "Do it" })
  const before = await client.timeline.get(issue.key)
  await api.db.execute(
    sql.raw(`alter table bord.event_log add constraint fail_derived
    check (issue_id <> '${issue.id}' or type <> 'issue.updated') not valid`)
  )
  const log = vi.spyOn(console, "error").mockImplementation(() => {})
  try {
    await expect(client.tasks.claim(task.id)).rejects.toMatchObject({ status: 500 })
  } finally {
    log.mockRestore()
    await api.db.execute(sql`alter table bord.event_log drop constraint fail_derived`)
  }
  expect((await client.issues.get(issue.id)).state).toBe("todo")
  expect((await client.tasks.get(task.id)).state).toBe("ready")
  expect(await client.timeline.get(issue.key)).toEqual(before)
  expect(await api.db.select().from(eventLog).where(eq(eventLog.issueId, issue.id))).toHaveLength(2)
})

it("limits imported files to the message's project and refuses tombstones", async () => {
  const client = api.as(owner)
  const issue = await client.issues.create({ project: "ATOM", title: "With a file" })
  const comment = await client.comments.create(issue.key, { body: "Attached" })
  await api.db
    .insert(attachments)
    .values({
      id: "file1",
      messageId: comment.id,
      name: "file.txt",
      size: 4,
      objectKey: "internal-key",
      contentType: "text/plain",
    })
  const other = await client.projects.create({ key: "OTHERF", name: "Other files" })
  const key = await api.agentKey(owner, "limitedfiles", other.id)
  const send = vi
    .spyOn(S3Client.prototype, "send")
    .mockImplementation(async () => ({ Body: { transformToWebStream: () => new Response("file").body } }))
  try {
    await expect(api.anonymous().downloadAttachment("file1")).rejects.toMatchObject({ status: 401 })
    await expect(api.asAgent(key).downloadAttachment("file1")).rejects.toMatchObject({ status: 404 })
    expect(send).not.toHaveBeenCalled()
    const response = await client.downloadAttachment("file1")
    expect(await response.text()).toBe("file")
    expect(response.headers.get("content-disposition")).toContain("file.txt")
    await api.db.update(messages).set({ deleted: true }).where(eq(messages.id, comment.id))
    await expect(client.downloadAttachment("file1")).rejects.toMatchObject({ status: 404 })
    expect(send).toHaveBeenCalledTimes(1)
  } finally {
    send.mockRestore()
  }
})

it("deduplicates concurrent creates and never replays a claim secret", async () => {
  const client = api.as(owner)
  const options = { idempotencyKey: "request-17" }
  const [issue, retry] = await Promise.all(
    [1, 2].map(() => client.issues.create({ project: "ATOM", title: "Retry safely" }, options))
  )
  expect(issue!.id).toBe(retry!.id)
  await expect(client.issues.create({ project: "ATOM", title: "Different" }, options)).rejects.toMatchObject({
    status: 409,
  })
  const replies = await Promise.all([1, 2].map(() => client.comments.create(issue!.key, { body: "Once" }, options)))
  expect(replies[0]).toEqual(replies[1])
  const created = await Promise.all(
    [1, 2].map(() => client.tasks.create(issue!.key, { text: "Once", claim: true }, options))
  )
  expect(created[0]!.task.id).toBe(created[1]!.task.id)
  expect(created.filter((c) => c.claim !== null)).toHaveLength(1)
  expect((await client.tasks.list(issue!.key)).items).toHaveLength(1)
  expect((await client.comments.list(issue!.key)).items).toHaveLength(1)
})

it("releases a shared dependent once when two final prerequisites finish concurrently", async () => {
  const client = api.as(owner)
  const issue = await client.issues.create({ project: "ATOM", title: "Concurrent completion" })
  const prerequisites = await Promise.all(
    ["a", "b"].map((text) => client.tasks.create(issue.id, { text, claim: true }))
  )
  const { task } = await client.tasks.create(issue.id, { text: "both", needs: prerequisites.map((r) => r.task.id) })
  await Promise.all(
    prerequisites.map((r) =>
      client.tasks.complete(r.task.id, { epoch: r.claim!.epoch, token: r.claim!.token, result: "done" })
    )
  )
  expect((await client.tasks.get(task.id)).state).toBe("ready")
  const log = await api.db.select().from(activity).where(eq(activity.taskId, task.id))
  expect(log.filter((r) => r.entry.kind === "task_event" && r.entry.event === "task.ready")).toHaveLength(1)
})

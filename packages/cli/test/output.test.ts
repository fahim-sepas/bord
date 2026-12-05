import { describe, expect, it } from "vitest"
import type { IssueRelation } from "@bord/contracts"
import {
  formatInbox,
  formatIssueDetail,
  formatIssueTable,
  formatMe,
  formatTaskTable,
  formatTimeline,
  formatTimestamp,
  table,
} from "../src/output.ts"
import {
  actor,
  agentActor,
  inboxItem,
  issue,
  me,
  PROJECT_ID,
  task,
  USER_ID,
} from "./fixtures.ts"

const names = (userId: string | null) =>
  userId === USER_ID ? "ronin" : userId === null ? "—" : userId

describe("table", () => {
  it("aligns every column but the last", () => {
    expect(
      table(
        ["A", "B"],
        [
          ["1", "two"],
          ["333", "x"],
        ]
      )
    ).toBe("A    B\n1    two\n333  x")
  })
})

describe("timestamps and actors", () => {
  it("renders UTC timestamps compactly", () => {
    expect(formatTimestamp("2026-12-05T14:03:09.000Z")).toBe("2026-12-05 14:03")
  })

  it("shows an agent as name via owner", () => {
    const agentMe = { ...me(), actor: agentActor, projectScope: PROJECT_ID }
    expect(formatMe(agentMe, "API")).toContain(
      "claude (agent, on behalf of ronin)"
    )
    expect(formatMe(agentMe, "API")).toContain("project     API")
  })
})

describe("issues", () => {
  it("marks needs-input issues and resolves assignees", () => {
    const text = formatIssueTable([issue()], names)
    expect(text).toContain("!API-12")
    expect(text).toContain("in_progress")
    expect(text).toContain("ronin")
    expect(text).toContain("type=feature, area=auth")
  })

  it("renders fields, relations, tasks and timeline", () => {
    const relation: IssueRelation = {
      id: "0193a000-0000-7000-8000-000000000030",
      type: "blocked_by",
      issue: {
        id: "0193a000-0000-7000-8000-000000000031",
        key: "API-10",
        title: "Fix the auth bug",
        state: "todo",
      },
      createdBy: actor,
      createdAt: "2026-12-05T12:00:00.000Z",
    }
    const text = formatIssueDetail(issue(), names, {
      relations: [relation],
      tasks: [task("1843")],
      timeline: [
        {
          kind: "comment",
          id: "99",
          at: "2026-12-05T13:00:00.000Z",
          comment: {
            id: "99",
            body: "Picked this up.",
            author: agentActor,
            authorDisplay: "claude via ronin",
            createdAt: "2026-12-05T13:00:00.000Z",
            editedAt: null,
          },
        },
      ],
      unavailable: [],
    })
    expect(text).toContain("API-12  Exchange agent keys")
    expect(text).toContain("needs input yes")
    expect(text).toContain("blocked_by  API-10")
    expect(text).toContain("1843")
    expect(text).toContain("claude via ronin  comment")
    expect(text).toContain("Description")
  })

  it("says when a section is not implemented", () => {
    const text = formatIssueDetail(issue(), names, {
      relations: [],
      tasks: [],
      timeline: [],
      unavailable: ["relations", "tasks", "timeline"],
    })
    expect(text.match(/not implemented on this server yet/g)).toHaveLength(3)
  })
})

describe("tasks and timeline", () => {
  it("shows claims, approvals and dependencies", () => {
    const text = formatTaskTable([
      task("1843", {
        state: "claimed",
        awaitingApproval: true,
        needs: ["1842"],
        claim: {
          actor: `bord:user:${USER_ID}`,
          claimedBy: agentActor,
          until: "2026-12-05T14:05:00.000Z",
        },
      }),
    ])
    expect(text).toContain("claimed (approval)")
    expect(text).toContain("claude via ronin")
    expect(text).toContain("2026-12-05 14:05")
    expect(text).toContain("1842")
  })

  it("formats issue edits and task events", () => {
    const text = formatTimeline([
      {
        kind: "issue_updated",
        id: "1",
        at: "2026-12-05T12:00:00.000Z",
        actor,
        changes: [{ field: "state", from: "todo", to: "in_progress" }],
      },
      {
        kind: "task_event",
        id: "2",
        at: "2026-12-05T12:01:00.000Z",
        actor: agentActor,
        taskId: "1843",
        state: "completed",
        text: "Done in abc123",
      },
    ])
    expect(text).toContain("issue updated  state: todo → in_progress")
    expect(text).toContain("claude via ronin  task 1843 → completed")
    expect(text).toContain("Done in abc123")
  })

  it("shows bord as a system actor, resolves user ids and prints the note", () => {
    const text = formatTimeline(
      [
        {
          kind: "issue_updated",
          id: "1",
          at: "2026-12-05T12:00:00.000Z",
          actor: { kind: "system", name: "bord", displayName: "bord" },
          changes: [
            { field: "state", from: "todo", to: "in_progress" },
            { field: "assigneeUserId", from: null, to: USER_ID },
          ],
          note: "a task was claimed",
        },
        {
          kind: "task_event",
          id: "2",
          at: "2026-12-05T12:01:00.000Z",
          actor: { kind: "system", name: "bord", displayName: "bord" },
          taskId: "1843",
          state: "ready",
          text: "task is ready",
        },
      ],
      names
    )
    expect(text).toContain(
      "bord  issue updated  state: todo → in_progress, assignee: none → ronin  (a task was claimed)"
    )
    expect(text).toContain("bord  task 1843 → ready")
    expect(text).not.toContain("unknown")
    expect(text).not.toContain(USER_ID)
  })
})

describe("inbox", () => {
  it("shows kind, issue, summary and read state", () => {
    const text = formatInbox([inboxItem()])
    expect(text).toContain("needs_input")
    expect(text).toContain("API-12")
    expect(text).toContain("claude asks")
    expect(text).toMatch(/\bno\b/)
  })
})

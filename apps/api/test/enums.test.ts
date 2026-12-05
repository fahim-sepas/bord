import { InboxKind, IssueState, Priority, RelationType, Role } from "@bord/contracts"
import { inboxKindEnum, issueStateEnum, priorityEnum, relationTypeEnum, roleEnum } from "@bord/db"
import { describe, expect, it } from "vitest"

/** The db enums mirror the contract's; this fails when one side changes alone. */
describe("db enums match the contract", () => {
  it.each([
    ["issue_state", issueStateEnum.enumValues, IssueState.options],
    ["priority", priorityEnum.enumValues, Priority.options],
    ["relation_type", relationTypeEnum.enumValues, RelationType.options],
    ["inbox_kind", inboxKindEnum.enumValues, InboxKind.options],
    ["role", roleEnum.enumValues, Role.options],
  ])("%s", (_, db, contract) => {
    expect([...db]).toEqual([...contract])
  })
})

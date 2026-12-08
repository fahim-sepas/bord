import type { Issue, Task } from "@bord/contracts"

function firstLine(text: string) {
  return text.split("\n")[0]?.trim() || text.trim()
}

/**
 * Generates a token-efficient Markdown handoff prompt for an AI coding agent
 * (Claude Code, Codex, Cursor, T3 Code) with exact bord MCP/CLI workflow steps.
 */
export function buildAgentBrief(issue: Issue, tasks: Task[] = []): string {
  const lines: string[] = [
    `# Work on ${issue.key}: ${issue.title}`,
    "",
    `- **Issue**: \`${issue.key}\` (${issue.state}, priority: ${issue.priority})`,
    ...(issue.labels.length > 0 ? [`- **Labels**: ${issue.labels.join(", ")}`] : []),
    ...(issue.dueDate ? [`- **Due**: ${issue.dueDate}`] : []),
    ...(issue.needsInput ? ["- **Status**: Needs human input (check blocked tasks below)"] : []),
    "",
  ]

  if (issue.description.trim()) {
    lines.push("## Context & Requirements", "", issue.description.trim(), "")
  }

  if (tasks.length > 0) {
    lines.push("## Tasks", "")
    for (const task of tasks) {
      const marker =
        task.state === "completed"
          ? "[x]"
          : task.state === "canceled"
            ? "[-]"
            : "[ ]"
      const deps = task.needs.length > 0 ? ` (needs: ${task.needs.join(", ")})` : ""
      lines.push(`- ${marker} \`${task.id}\` **[${task.state}]** ${firstLine(task.text)}${deps}`)
      if (task.blocked?.reason) {
        lines.push(`  - Blocked question: ${task.blocked.reason}`)
      }
      if (task.result) {
        lines.push(`  - Result: ${firstLine(task.result)}`)
      }
    }
    lines.push("")
  }

  lines.push(
    "## bord Agent Workflow",
    "1. Call `get_issue` and `get_timeline` for `" + issue.key + "` before acting.",
    "2. Claim a `ready` task with `claim_task` (or create one with `create_task` if none fits). Renew the lease while working.",
    "3. If anything is ambiguous, call `block_task_with_question` and `wait_for_task` — do not guess.",
    "4. Finish with `complete_task` including concrete proof (commit SHA, test output, links). Never mark the issue `done` directly."
  )

  return lines.join("\n")
}

export function buildMultiIssueBrief(selected: Issue[]): string {
  const lines = [
    `# Triage & Execute ${selected.length} bord Issues`,
    "",
    ...selected.map(
      (i) =>
        `- \`${i.key}\` [${i.state} · ${i.priority}] ${i.title}${i.needsInput ? " (needs input)" : ""}`
    ),
    "",
    "Read each issue (`get_issue`, `get_timeline`), claim ready tasks (`claim_task`), ask questions via `block_task_with_question` if blocked, and complete with proof (`complete_task`).",
  ]
  return lines.join("\n")
}

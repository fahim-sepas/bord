import { z } from "zod"
import { Id, Timestamp } from "./common.ts"
import { IssueListQuery } from "./issues.ts"

/** A saved filter for the issue list. `filter` is an issue list query without paging. */
export const SavedViewFilter = IssueListQuery.omit({ cursor: true, limit: true })
export type SavedViewFilter = z.input<typeof SavedViewFilter>

export const SavedView = z.object({
  id: Id,
  userId: Id,
  name: z.string(),
  filter: SavedViewFilter,
  /** Show as a kanban board (per-project toggle in the UI). */
  layout: z.enum(["list", "kanban"]),
  createdAt: Timestamp,
  updatedAt: Timestamp,
})
export type SavedView = z.infer<typeof SavedView>

export const CreateSavedView = z.object({
  name: z.string().trim().min(1).max(120),
  filter: SavedViewFilter,
  layout: z.enum(["list", "kanban"]).default("list"),
})
export type CreateSavedView = z.input<typeof CreateSavedView>

export const UpdateSavedView = CreateSavedView.partial()
export type UpdateSavedView = z.input<typeof UpdateSavedView>

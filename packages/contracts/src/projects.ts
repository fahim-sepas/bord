import { z } from "zod"
import { Id, queryBool, Timestamp } from "./common.ts"

/** `API`, `WEB`: 2–10 uppercase letters/digits, starting with a letter. Issues read `API-123`. */
export const ProjectKey = z
  .string()
  .regex(/^[A-Z][A-Z0-9]{1,9}$/, "2-10 uppercase letters or digits, starting with a letter")
export type ProjectKey = z.infer<typeof ProjectKey>

/**
 * A project's board channel. Board channels are lowercase, so project `API`
 * lives in `projects/api`. Issue threads and their tasks are threads there.
 */
export function projectChannel(key: string) {
  return `projects/${key.toLowerCase()}`
}

export const Project = z.object({
  id: Id,
  key: ProjectKey,
  name: z.string(),
  description: z.string(),
  /** When on, tasks agents create start held until a person approves them. */
  requireAgentTaskApproval: z.boolean(),
  boardChannel: z.string(),
  archived: z.boolean(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
})
export type Project = z.infer<typeof Project>

export const CreateProject = z.object({
  key: ProjectKey,
  name: z.string().trim().min(1).max(120),
  description: z.string().max(10_000).default(""),
  requireAgentTaskApproval: z.boolean().default(false),
})
export type CreateProject = z.input<typeof CreateProject>

/** The key is permanent: issue keys and the board channel are derived from it. */
export const UpdateProject = z
  .object({
    name: z.string().trim().min(1).max(120),
    description: z.string().max(10_000),
    requireAgentTaskApproval: z.boolean(),
    archived: z.boolean(),
  })
  .partial()
export type UpdateProject = z.infer<typeof UpdateProject>

export const ProjectListQuery = z.object({
  archived: queryBool,
})
export type ProjectListQuery = z.input<typeof ProjectListQuery>

/** Path param: a project's id or its key (`API`). */
export const ProjectRef = z.string().min(1)

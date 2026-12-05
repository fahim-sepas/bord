import type { ParsedBody, SavedView } from "@bord/contracts"
import { type Db, type SavedViewRow, savedViews } from "@bord/db"
import { and, asc, eq } from "drizzle-orm"
import type { Actor } from "../auth/types.ts"
import { actorUser } from "../auth/types.ts"
import { notFound } from "../http/errors.ts"

/** Saved views are personal: every query is scoped to the caller. */
export function toSavedView(row: SavedViewRow): SavedView {
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    filter: row.filter as SavedView["filter"],
    layout: row.layout,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

const mine = (actor: Actor, id: string) => and(eq(savedViews.id, id), eq(savedViews.userId, actorUser(actor).id))

export async function listSavedViews(db: Db, actor: Actor): Promise<SavedView[]> {
  const rows = await db
    .select()
    .from(savedViews)
    .where(eq(savedViews.userId, actorUser(actor).id))
    .orderBy(asc(savedViews.name), asc(savedViews.createdAt))
  return rows.map(toSavedView)
}

export async function getSavedView(db: Db, actor: Actor, id: string): Promise<SavedView> {
  const [row] = await db.select().from(savedViews).where(mine(actor, id))
  if (!row) throw notFound(`view ${id}`)
  return toSavedView(row)
}

export async function createSavedView(db: Db, actor: Actor, input: ParsedBody<"createSavedView">): Promise<SavedView> {
  const [row] = await db
    .insert(savedViews)
    .values({ userId: actorUser(actor).id, name: input.name, filter: dropUndefined(input.filter), layout: input.layout })
    .returning()
  return toSavedView(row!)
}

export async function updateSavedView(
  db: Db,
  actor: Actor,
  id: string,
  input: ParsedBody<"updateSavedView">
): Promise<SavedView> {
  const set = {
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.filter !== undefined ? { filter: dropUndefined(input.filter) } : {}),
    ...(input.layout !== undefined ? { layout: input.layout } : {}),
  }
  if (Object.keys(set).length === 0) return getSavedView(db, actor, id)
  const [row] = await db.update(savedViews).set(set).where(mine(actor, id)).returning()
  if (!row) throw notFound(`view ${id}`)
  return toSavedView(row)
}

export async function deleteSavedView(db: Db, actor: Actor, id: string) {
  const [row] = await db.delete(savedViews).where(mine(actor, id)).returning({ id: savedViews.id })
  if (!row) throw notFound(`view ${id}`)
}

/** Keeps jsonb tidy: parsed filters carry `key: undefined` for every unset field. */
function dropUndefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T
}

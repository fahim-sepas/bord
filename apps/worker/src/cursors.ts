import { type Db, type Tx, workerCursors } from "@bord/db"
import { eq, sql } from "drizzle-orm"

/** Where a consumer has read up to, or null on its very first run. */
export async function readCursor(db: Db | Tx, name: string): Promise<string | null> {
  const [row] = await db.select().from(workerCursors).where(eq(workerCursors.name, name))
  return row?.position ?? null
}

/** Creates a consumer at `position` if it doesn't exist yet. */
export async function initCursor(db: Db | Tx, name: string, position: string) {
  await db.insert(workerCursors).values({ name, position }).onConflictDoNothing()
}

/**
 * Advances a consumer's cursor. Positions are event ids and may only move
 * forward: an older write is ignored rather than rewinding the stream.
 */
export async function writeCursor(db: Db | Tx, name: string, position: string) {
  await db
    .insert(workerCursors)
    .values({ name, position })
    .onConflictDoUpdate({
      target: workerCursors.name,
      set: {
        position: sql`greatest(${workerCursors.position}::bigint, excluded.position::bigint)::text`,
        updatedAt: new Date(),
      },
    })
}

import { type Db, type Tx, workerCursors } from "@bord/db"
import { eq } from "drizzle-orm"

/** Where a consumer has read up to, or null on its very first run. */
export async function readCursor(db: Db | Tx, name: string): Promise<string | null> {
  const [row] = await db.select().from(workerCursors).where(eq(workerCursors.name, name))
  return row?.position ?? null
}

export async function writeCursor(db: Db | Tx, name: string, position: string) {
  await db
    .insert(workerCursors)
    .values({ name, position })
    .onConflictDoUpdate({ target: workerCursors.name, set: { position, updatedAt: new Date() } })
}

import { readFile } from "node:fs/promises"
import { createDb, requireNativeSchema } from "@bord/db"
import { sql, TransactionRollbackError } from "drizzle-orm"
import { expect, it } from "vitest"

const migration = new URL("../../../packages/db/drizzle/0008_legacy_schema_guard.sql", import.meta.url)

it("blocks startup when the default bord role created legacy messages in its own schema", async () => {
  const { db, close } = createDb(process.env.TEST_DATABASE_URL!, { max: 1 })
  try {
    const guard = sql.raw(await readFile(migration, "utf8"))
    await expect(
      db.transaction(async (tx) => {
        await tx.execute(sql`create table bord.board_messages (id bigint)`)
        await tx.execute(guard)
        await requireNativeSchema(tx)

        await tx.execute(sql`insert into bord.board_messages values (1)`)
        await tx.execute(guard)
        await expect(requireNativeSchema(tx)).rejects.toThrow("Legacy data awaits import")

        await tx.execute(sql`update bord.worker_cursors set position = '1' where name = 'legacy-import'`)
        await tx.execute(guard)
        await requireNativeSchema(tx)
        tx.rollback()
      })
    ).rejects.toBeInstanceOf(TransactionRollbackError)
  } finally {
    await close()
  }
})

/** Applies bord's drizzle migrations (schema `bord`). Board's own tables are migrated by apps/api. */
import { fileURLToPath } from "node:url"
import { migrate } from "drizzle-orm/postgres-js/migrator"
import { createDb } from "./client.ts"
import { MIGRATIONS_SCHEMA, MIGRATIONS_TABLE } from "./config.ts"

export async function migrateBord(url?: string) {
  const { db, close } = createDb(url, { max: 1 })
  try {
    await migrate(db, {
      migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
      migrationsSchema: MIGRATIONS_SCHEMA,
      migrationsTable: MIGRATIONS_TABLE,
    })
  } finally {
    await close()
  }
}

if (import.meta.main) {
  await migrateBord()
  console.log("bord schema migrated")
}

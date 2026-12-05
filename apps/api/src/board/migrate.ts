/** Applies board's sql/postgres/schema.sql (tables in `public`) when the database is behind. */
import { postgres } from "@vercel/board/backend-postgres"

export async function migrateBoard(connectionString: string) {
  const backend = postgres({
    connectionString,
    max: 1,
    blob: { put: async () => {}, get: async () => null },
  })
  try {
    const before = await backend.tables()
    await backend.migrate()
    const after = await backend.tables()
    return { before: before.applied, after: after.applied, current: after.current }
  } finally {
    await backend.close()
  }
}

if (import.meta.main) {
  const url = process.env.DATABASE_URL
  if (!url) throw new Error("DATABASE_URL is not set")
  const result = await migrateBoard(url)
  console.log(`board schema: ${result.before ?? "none"} → ${result.after} (release ${result.current})`)
}

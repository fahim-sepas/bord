import { createDb, migrateBord } from "@bord/db"
import { migrateBoard } from "../src/board/migrate.ts"

/** Resets the test database (both bord's schema and board's) and migrates it. */
export default async function setup() {
  const url = process.env.TEST_DATABASE_URL
  if (!url) throw new Error("TEST_DATABASE_URL is not set: copy .env.example to .env and `docker compose up -d`")
  if (!/test/.test(new URL(url).pathname)) throw new Error(`refusing to reset ${url}: its database name must contain "test"`)
  const { sql, close } = createDb(url, { max: 1 })
  try {
    await sql`drop schema if exists bord cascade`
    await sql`drop schema if exists drizzle cascade`
    await sql`drop schema public cascade`
    await sql`create schema public`
  } finally {
    await close()
  }
  await migrateBord(url)
  await migrateBoard(url)
}

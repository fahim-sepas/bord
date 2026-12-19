import { sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/postgres-js"
import postgres from "postgres"
import * as schema from "./schema.ts"

export type Db = ReturnType<typeof createDb>["db"]
/** A transaction handle; same query API as Db. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0]

export function databaseUrl(): string {
  const url = process.env.DATABASE_URL
  if (!url) throw new Error("DATABASE_URL is not set (see .env.example)")
  return url
}

/** One postgres.js pool + drizzle. Call `close()` on shutdown. */
export function createDb(url = databaseUrl(), options: { max?: number } = {}) {
  const sql = postgres(url, { max: options.max ?? 10, onnotice: () => {} })
  const db = drizzle(sql, { schema, casing: "snake_case" })
  return { db, sql, close: () => sql.end({ timeout: 5 }) }
}

export async function nextMessageId(tx: Tx): Promise<string> {
  const [row] = await tx.execute<{ id: string }>(sql`select nextval('bord.message_id_seq')::text as id`)
  return row!.id
}

/** Refuse to issue new IDs or run workers before an upgrade has finished. */
export async function requireNativeSchema(db: Db | Tx) {
  const [row] = await db.execute(sql`
    select 1 from bord.worker_cursors
    where name = 'legacy-import' and position = '0'
  `)
  if (row) throw new Error("Legacy data awaits import. Keep writers stopped and follow docs/board-import.md.")
  await db.execute(sql`select 1 from bord.tasks, bord.create_requests limit 0`)
}

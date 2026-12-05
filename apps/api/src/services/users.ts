import { type Db, users } from "@bord/db"
import { eq } from "drizzle-orm"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A person by id or username, or null. */
export async function findUser(db: Db, idOrUsername: string) {
  const [user] = await db
    .select()
    .from(users)
    .where(UUID.test(idOrUsername) ? eq(users.id, idOrUsername) : eq(users.username, idOrUsername.toLowerCase()))
  return user ?? null
}

/**
 * Create a person or reset their password, from the server. How the first
 * admin gets in when sign-up is closed (the production default), and how an
 * admin helps someone who forgot their password.
 *
 *   pnpm user <username> --name "Full Name" --email you@corp.example [--role admin]
 *   pnpm user <username>                       # existing person: new password
 *   pnpm user <username> --role admin          # existing person: change role (+ new password)
 *   echo "$PW" | pnpm user <username> --password-stdin
 *
 * Without --password-stdin a random password is generated and printed once.
 * Setting a password signs the person out everywhere.
 */
import { randomBytes } from "node:crypto"
import { text } from "node:stream/consumers"
import { parseArgs } from "node:util"
import { Role, Username } from "@bord/contracts"
import { accounts, createDb, sessions, users } from "@bord/db"
import { hashPassword } from "better-auth/crypto"
import { eq } from "drizzle-orm"
import { z } from "zod"
import { loadConfig } from "./config.ts"

const USAGE = 'usage: pnpm user <username> [--name "Full Name"] [--email e] [--role admin|member] [--password-stdin]'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    name: { type: "string" },
    email: { type: "string" },
    role: { type: "string" },
    "password-stdin": { type: "boolean", default: false },
  },
})

function fail(message: string): never {
  console.error(`${message}\n${USAGE}`)
  process.exit(1)
}

const username = positionals[0]?.toLowerCase()
if (!username || positionals.length > 1) fail("give exactly one username")
if (!Username.safeParse(username).success) fail(`invalid username "${username}": lowercase letters, digits, _ and -`)
const role = values.role === undefined ? undefined : Role.safeParse(values.role).data
if (values.role !== undefined && !role) fail(`--role must be admin or member`)
if (values.email !== undefined && !z.email().safeParse(values.email).success) fail(`invalid --email "${values.email}"`)

const password = values["password-stdin"] ? (await text(process.stdin)).replace(/\r?\n$/, "") : randomBytes(12).toString("base64url")
if (password.length < 8) fail("the password needs at least 8 characters")

const config = loadConfig()
const { db, close } = createDb(config.databaseUrl, { max: 1 })
try {
  const hash = await hashPassword(password)
  const person = await db.transaction(async (tx) => {
    let [user] = await tx.select().from(users).where(eq(users.username, username))
    if (!user) {
      if (!values.name || !values.email) fail(`${username} doesn't exist yet: --name and --email are required to create them`)
      ;[user] = await tx
        .insert(users)
        .values({ username, displayName: values.name, email: values.email.toLowerCase(), role: role ?? "member" })
        .returning()
      console.log(`created ${username} (${role ?? "member"})`)
    } else {
      const changes = {
        ...(values.name ? { displayName: values.name } : {}),
        ...(values.email ? { email: values.email.toLowerCase() } : {}),
        ...(role ? { role } : {}),
      }
      if (Object.keys(changes).length) [user] = await tx.update(users).set(changes).where(eq(users.id, user.id)).returning()
      console.log(`updated ${username} (${user!.role})`)
    }
    await tx
      .insert(accounts)
      .values({ userId: user!.id, accountId: user!.id, providerId: "credential", password: hash })
      .onConflictDoUpdate({ target: [accounts.providerId, accounts.accountId], set: { password: hash } })
    await tx.delete(sessions).where(eq(sessions.userId, user!.id))
    return user!
  })
  if (values["password-stdin"]) console.log(`password set for ${person.username}; their sessions were signed out`)
  else console.log(`password for ${person.username} (shown once): ${password}`)
} finally {
  await close()
}

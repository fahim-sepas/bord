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
import { text } from "node:stream/consumers"
import { parseArgs } from "node:util"
import { Role, Username } from "@bord/contracts"
import { createDb, users } from "@bord/db"
import { eq } from "drizzle-orm"
import { z } from "zod"
import { loadConfig } from "./config.ts"
import { ApiError } from "./http/errors.ts"
import { createPerson, resetPassword, updatePerson } from "./services/people.ts"

const USAGE = 'usage: pnpm user <username> [--name "Full Name"] [--email e] [--role admin|member] [--password-stdin] [--create-only]'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    name: { type: "string" },
    email: { type: "string" },
    role: { type: "string" },
    "create-only": { type: "boolean" },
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

const explicitPassword = values["password-stdin"] ? (await text(process.stdin)).replace(/\r?\n$/, "") : undefined
if (explicitPassword !== undefined && explicitPassword.length < 8) fail("the password needs at least 8 characters")

const config = loadConfig()
const { db, close } = createDb(config.databaseUrl, { max: 1 })
try {
  const [existing] = await db.select().from(users).where(eq(users.username, username))
  if (!existing) {
    if (!values.name || !values.email) fail(`${username} doesn't exist yet: --name and --email are required to create them`)
    const { user, password } = await createPerson(
      db,
      {
        username,
        displayName: values.name,
        email: values.email.toLowerCase(),
        role: role ?? "member",
      },
      explicitPassword === undefined ? {} : { password: explicitPassword }
    )
    console.log(`created ${username} (${user.role})`)
    if (explicitPassword !== undefined) console.log(`password set for ${user.username}; their sessions were signed out`)
    else console.log(`password for ${user.username} (shown once): ${password}`)
  } else {
    if (values["create-only"]) fail(`${username} already exists; no changes made`)
    const changes = {
      ...(values.name ? { displayName: values.name } : {}),
      ...(values.email ? { email: values.email.toLowerCase() } : {}),
      ...(role ? { role } : {}),
    }
    const person = Object.keys(changes).length ? await updatePerson(db, null, existing.id, changes) : existing
    console.log(`updated ${username} (${person.role})`)
    const reset = await resetPassword(db, person.id, explicitPassword === undefined ? {} : { password: explicitPassword })
    if (explicitPassword !== undefined) console.log(`password set for ${reset.user.username}; their sessions were signed out`)
    else console.log(`password for ${reset.user.username} (shown once): ${reset.password}`)
  }
} catch (error) {
  if (error instanceof ApiError) {
    console.error(error.message)
    process.exitCode = 1
  } else {
    throw error
  }
} finally {
  await close()
}

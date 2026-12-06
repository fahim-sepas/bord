/**
 * Admin people operations: create a person, reset a password, edit a person.
 * The routes (`routes/identity.ts`) and `pnpm user` share these, so the
 * one-time password rules and the "never leave no active admin" guard live in
 * one place.
 *
 * Deactivating a person keeps their agent keys: auth refuses a key while its
 * owner is deactivated, so reactivating restores it.
 */
import { randomBytes } from "node:crypto"
import type { ParsedBody } from "@bord/contracts"
import { accounts, type Db, sessions, type UserRow, users } from "@bord/db"
import { hashPassword } from "better-auth/crypto"
import { and, asc, eq, isNull } from "drizzle-orm"
import type { Actor } from "../auth/types.ts"
import { ApiError, forbidden, notFound } from "../http/errors.ts"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A one-time password, exactly like `pnpm user` always generated. */
function generatePassword(): string {
  return randomBytes(12).toString("base64url")
}

function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const code = (error as { code?: unknown }).code ?? (error as { cause?: { code?: unknown } }).cause?.code
  return code === "23505"
}

/** A person by id or username, for a WHERE clause. */
function userWhere(ref: string) {
  return UUID.test(ref) ? eq(users.id, ref) : eq(users.username, ref.toLowerCase())
}

/**
 * Adds a person and their sign-in credential in one transaction. Answers the
 * new one-time password: it is shown only in this answer.
 */
export async function createPerson(
  db: Db,
  input: ParsedBody<"createUser">,
  options: { password?: string } = {}
): Promise<{ user: UserRow; password: string }> {
  const password = options.password ?? generatePassword()
  const hash = await hashPassword(password)
  return db.transaction(async (tx) => {
    const [taken] = await tx
      .select({ username: users.username, email: users.email })
      .from(users)
      .where(eq(users.username, input.username))
    if (taken) throw new ApiError("conflict", `username ${input.username} is taken`)
    const [emailTaken] = await tx.select({ username: users.username }).from(users).where(eq(users.email, input.email))
    if (emailTaken) throw new ApiError("conflict", `email ${input.email} is taken`)

    let user: UserRow
    try {
      const [inserted] = await tx
        .insert(users)
        .values({
          username: input.username,
          displayName: input.displayName,
          email: input.email,
          role: input.role,
        })
        .returning()
      user = inserted!
    } catch (error) {
      // A concurrent create won the unique index between the checks and the insert.
      if (isUniqueViolation(error)) {
        throw new ApiError("conflict", `username ${input.username} or email ${input.email} is taken`)
      }
      throw error
    }
    await tx
      .insert(accounts)
      .values({ userId: user!.id, accountId: user!.id, providerId: "credential", password: hash })
    return { user: user!, password }
  })
}

/**
 * Sets a new one-time password and signs the person out everywhere. With
 * `options.password`, uses that instead of generating one (`pnpm user
 * --password-stdin`).
 */
export async function resetPassword(
  db: Db,
  userId: string,
  options: { password?: string } = {}
): Promise<{ user: UserRow; password: string }> {
  const password = options.password ?? generatePassword()
  const hash = await hashPassword(password)
  return db.transaction(async (tx) => {
    const [user] = await tx.select().from(users).where(eq(users.id, userId))
    if (!user) throw notFound(`user ${userId}`)
    await tx
      .insert(accounts)
      .values({ userId: user.id, accountId: user.id, providerId: "credential", password: hash })
      .onConflictDoUpdate({ target: [accounts.providerId, accounts.accountId], set: { password: hash } })
    await tx.delete(sessions).where(eq(sessions.userId, user.id))
    return { user, password }
  })
}

/**
 * Admin edit of one person. `actor` is null for `pnpm user` (the server
 * operator), which only skips the self-deactivation check.
 *
 * The last-active-admin guard is race-safe: any patch that can affect an
 * admin's role or deactivation first locks every active admin row, so two
 * concurrent demotions can't both think another admin remains.
 */
export async function updatePerson(
  db: Db,
  actor: Actor | null,
  ref: string,
  patch: ParsedBody<"updateUser">
): Promise<UserRow> {
  return db.transaction(async (tx) => {
    // Lock the whole active-admin set before the target row: a consistent
    // order, so concurrent patches can't deadlock on each other.
    if (patch.role !== undefined || patch.deactivated !== undefined) {
      await tx
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.role, "admin"), isNull(users.deactivatedAt)))
        .orderBy(asc(users.id))
        .for("update")
    }
    const [found] = await tx.select().from(users).where(userWhere(ref)).for("update")
    if (!found) throw notFound(`user ${ref}`)

    if (patch.deactivated === true && found.deactivatedAt === null && actor?.kind === "user" && actor.user.id === found.id) {
      throw forbidden("you can't deactivate yourself")
    }

    const emailChanged = patch.email !== undefined && patch.email !== found.email
    if (emailChanged) {
      const [taken] = await tx.select({ username: users.username }).from(users).where(eq(users.email, patch.email!))
      if (taken) throw new ApiError("conflict", `email ${patch.email} is taken`)
    }

    const roleChanged = patch.role !== undefined && patch.role !== found.role
    const deactivationChanged =
      patch.deactivated !== undefined && patch.deactivated !== (found.deactivatedAt !== null)
    const displayNameChanged = patch.displayName !== undefined && patch.displayName !== found.displayName
    if (!emailChanged && !roleChanged && !deactivationChanged && !displayNameChanged) return found

    const leavesActiveAdmin =
      found.role === "admin" &&
      found.deactivatedAt === null &&
      ((roleChanged && patch.role === "member") || (deactivationChanged && patch.deactivated === true))
    if (leavesActiveAdmin) {
      const admins = await tx
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.role, "admin"), isNull(users.deactivatedAt)))
      if (admins.length <= 1) throw new ApiError("conflict", "that would leave no active admin")
    }

    let row: UserRow
    try {
      const [updated] = await tx
        .update(users)
        .set({
          ...(displayNameChanged ? { displayName: patch.displayName } : {}),
          ...(emailChanged ? { email: patch.email } : {}),
          ...(roleChanged ? { role: patch.role } : {}),
          ...(deactivationChanged ? { deactivatedAt: patch.deactivated ? new Date() : null } : {}),
        })
        .where(eq(users.id, found.id))
        .returning()
      row = updated!
    } catch (error) {
      if (isUniqueViolation(error)) throw new ApiError("conflict", `email ${patch.email} is taken`)
      throw error
    }
    // Deactivation signs them out; agent keys stay (auth checks the owner).
    if (deactivationChanged && patch.deactivated === true) {
      await tx.delete(sessions).where(eq(sessions.userId, found.id))
    }
    return row!
  })
}

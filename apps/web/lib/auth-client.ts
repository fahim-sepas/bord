import { usernameClient } from "better-auth/client/plugins"
import { createAuthClient } from "better-auth/react"

/**
 * better-auth's browser client. Same origin: Next proxies /api/auth/* to the
 * api, which serves better-auth there (apps/api/src/auth/better-auth.ts).
 */
export const authClient = createAuthClient({
  basePath: "/api/auth",
  plugins: [usernameClient()],
})

/** better-auth's error codes → what we tell people. */
export function authErrorMessage(
  error: { code?: string; message?: string; status?: number } | null | undefined
) {
  if (!error) return "Something went wrong."
  if (error.status === 429)
    return "Too many attempts. Wait a moment and try again."
  switch (error.code) {
    case "INVALID_USERNAME_OR_PASSWORD":
    case "INVALID_EMAIL_OR_PASSWORD":
      return "Wrong username or password."
    case "USERNAME_IS_ALREADY_TAKEN":
      return "That username is taken."
    case "USERNAME_TOO_SHORT":
    case "USERNAME_TOO_LONG":
    case "INVALID_USERNAME":
      return "Usernames start with a letter, then letters, digits, _ or - (up to 32)."
    case "USER_ALREADY_EXISTS":
    case "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL":
      return "An account with that email already exists."
    case "INVALID_PASSWORD":
      return "Your current password is wrong."
    case "PASSWORD_TOO_SHORT":
      return "Use at least 8 characters."
  }
  return error.message || "Something went wrong."
}

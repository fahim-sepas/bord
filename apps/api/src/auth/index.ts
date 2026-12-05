import type { Db } from "@bord/db"
import type { Config } from "../config.ts"
import { BetterAuthProvider } from "./better-auth.ts"
import { MockAuthProvider } from "./mock.ts"
import type { AuthProvider } from "./types.ts"

export * from "./types.ts"
export { AUTH_BASE_PATH } from "./better-auth.ts"

export function createAuthProvider(config: Config, db: Db): AuthProvider {
  switch (config.auth) {
    case "better-auth":
      return new BetterAuthProvider(config, db)
    case "mock":
      return new MockAuthProvider(db)
  }
}

import type { Db } from "@bord/db"
import type { Config } from "../config.ts"
import { MockAuthProvider } from "./mock.ts"
import type { AuthProvider } from "./types.ts"

export * from "./types.ts"

export function createAuthProvider(config: Config, db: Db): AuthProvider {
  switch (config.auth) {
    case "mock":
      return new MockAuthProvider(db)
  }
}

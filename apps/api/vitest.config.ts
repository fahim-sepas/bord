import { existsSync } from "node:fs"
import { defineConfig } from "vitest/config"

// Tests read TEST_DATABASE_URL (and S3_*) from the repo's .env when it exists.
if (existsSync("../../.env")) process.loadEnvFile("../../.env")

export default defineConfig({
  test: {
    globalSetup: ["./test/global-setup.ts"],
    // One database, reset once: files share it, so run them one at a time.
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 60_000,
  },
})

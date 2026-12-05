import { defineConfig } from "drizzle-kit"

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema.ts",
  out: "./drizzle",
  casing: "snake_case",
  schemaFilter: ["bord"],
  dbCredentials: { url: process.env.DATABASE_URL ?? "postgres://bord:bord@localhost:5434/bord" },
  migrations: { schema: "bord", table: "__drizzle_migrations" },
})

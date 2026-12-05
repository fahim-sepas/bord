/** Everything the api reads from the environment, read once. See .env.example. */
export type Config = {
  port: number
  databaseUrl: string
  /** Public URL of board's mount, e.g. http://localhost:4000/api/board. */
  boardUrl: string
  boardAutoMigrate: boolean
  auth: "mock"
  s3: {
    endpoint: string | undefined
    region: string
    bucket: string
    accessKeyId: string | undefined
    secretAccessKey: string | undefined
    forcePathStyle: boolean
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = Number(env.PORT ?? 4000)
  const databaseUrl = env.DATABASE_URL
  if (!databaseUrl) throw new Error("DATABASE_URL is not set (copy .env.example to .env)")
  const auth = env.BORD_AUTH ?? "mock"
  if (auth !== "mock") throw new Error(`BORD_AUTH=${auth}: only "mock" exists in the MVP`)
  return {
    port,
    databaseUrl,
    boardUrl: (env.BORD_BOARD_URL ?? `http://localhost:${port}/api/board`).replace(/\/+$/, ""),
    boardAutoMigrate: (env.BOARD_AUTO_MIGRATE ?? "true") === "true",
    auth,
    s3: {
      endpoint: env.S3_ENDPOINT || undefined,
      region: env.S3_REGION ?? "us-east-1",
      bucket: env.S3_BUCKET ?? "bord-board",
      accessKeyId: env.S3_ACCESS_KEY_ID || undefined,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY || undefined,
      forcePathStyle: (env.S3_FORCE_PATH_STYLE ?? "true") === "true",
    },
  }
}

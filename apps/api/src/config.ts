/** Everything the api reads from the environment, read once. See .env.example. */
export type Config = {
  port: number
  databaseUrl: string
  /** Public URL of board's mount, e.g. http://localhost:4000/api/board. */
  boardUrl: string
  boardAutoMigrate: boolean
  /** `better-auth` (passwords, sessions) or `mock` (dev/test: x-bord-user, dev cookie). */
  auth: AuthMode
  betterAuth: {
    /** Signs session cookies. Unset: a dev-only fallback; the api refuses to start in production. */
    secret: string | undefined
    /** Public origin people reach the app on (the web, which proxies /api/*). Required in production. */
    url: string | undefined
    /** Extra origins allowed to call /api/auth/* (comma-separated in env). */
    trustedOrigins: string[]
    /** Whether anyone can create an account at /api/auth/sign-up/email. */
    allowSignUp: boolean
    /**
     * Header carrying the client's IP, set (overwritten, single value) by the
     * reverse proxy in front of the web. Rate limits and session IPs key off it.
     */
    clientIpHeader: string
  }
  s3: {
    endpoint: string | undefined
    region: string
    bucket: string
    accessKeyId: string | undefined
    secretAccessKey: string | undefined
    forcePathStyle: boolean
  }
}

export type AuthMode = "better-auth" | "mock"

const DEV_APP_URL = "http://localhost:3000"

/** The app's public URL (BETTER_AUTH_URL); a localhost default outside production. */
export function appUrl(config: Config): string {
  if (config.betterAuth.url) return config.betterAuth.url
  if (process.env.NODE_ENV === "production") throw new Error("BETTER_AUTH_URL is not set (the public URL of the web app)")
  return DEV_APP_URL
}

/** Origins allowed to make cookie-authenticated writes: the app plus BETTER_AUTH_TRUSTED_ORIGINS. */
export function appOrigins(config: Config): Set<string> {
  const origins = [appUrl(config), ...config.betterAuth.trustedOrigins].flatMap((value) => {
    try {
      return [new URL(value).origin]
    } catch {
      return []
    }
  })
  return new Set(origins)
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = Number(env.PORT ?? 4000)
  const databaseUrl = env.DATABASE_URL
  if (!databaseUrl) throw new Error("DATABASE_URL is not set (copy .env.example to .env)")
  const auth = env.BORD_AUTH ?? "better-auth"
  if (auth !== "better-auth" && auth !== "mock") {
    throw new Error(`BORD_AUTH=${auth}: expected "better-auth" or "mock"`)
  }
  const production = env.NODE_ENV === "production"
  if (production && auth === "mock") throw new Error("BORD_AUTH=mock lets anyone act as anyone; refusing in production")
  return {
    port,
    databaseUrl,
    boardUrl: (env.BORD_BOARD_URL ?? `http://localhost:${port}/api/board`).replace(/\/+$/, ""),
    boardAutoMigrate: (env.BOARD_AUTO_MIGRATE ?? "true") === "true",
    auth,
    betterAuth: {
      secret: env.BETTER_AUTH_SECRET || env.AUTH_SECRET || undefined,
      url: env.BETTER_AUTH_URL?.replace(/\/+$/, "") || undefined,
      trustedOrigins: (env.BETTER_AUTH_TRUSTED_ORIGINS ?? "")
        .split(",")
        .map((origin) => origin.trim())
        .filter(Boolean),
      allowSignUp: (env.BORD_AUTH_ALLOW_SIGNUP ?? (production ? "false" : "true")) === "true",
      clientIpHeader: (env.BORD_CLIENT_IP_HEADER ?? "x-real-ip").toLowerCase(),
    },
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

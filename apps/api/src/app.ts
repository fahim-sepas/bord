import { Hono } from "hono"
import { logger } from "hono/logger"
import { AUTH_BASE_PATH } from "./auth/index.ts"
import { BOARD_BASE_PATH } from "./board/index.ts"
import { appOrigins } from "./config.ts"
import type { AppEnv, Deps } from "./deps.ts"
import { ApiError } from "./http/errors.ts"
import { mountContract } from "./http/router.ts"
import { handlers } from "./routes/index.ts"

export function createApp(deps: Deps, options: { log?: boolean } = {}) {
  const app = new Hono<AppEnv>()
  if (options.log) app.use(logger())

  // The auth provider's own endpoints (better-auth: sign-in, sign-up,
  // sign-out, sessions, passwords). They manage sessions themselves.
  const authHandler = deps.auth.handler?.bind(deps.auth)
  if (authHandler) app.on(["GET", "POST"], `${AUTH_BASE_PATH}/*`, (c) => authHandler(c.req.raw))

  // CSRF for our API and board: a write that authenticates by cookie must come
  // from the app itself. SameSite=Lax stops cross-site posts but not sibling
  // subdomains (same-site). /api/auth/* has better-auth's own checks; bearer
  // (agent key) requests carry no ambient credentials.
  const origins = appOrigins(deps.config)
  app.use("/api/*", async (c, next) => {
    const method = c.req.method
    const write = method !== "GET" && method !== "HEAD" && method !== "OPTIONS"
    if (write && c.req.header("cookie") && !c.req.header("authorization") && !c.req.path.startsWith(`${AUTH_BASE_PATH}/`)) {
      const site = c.req.header("sec-fetch-site")
      const origin = c.req.header("origin")
      if ((site && site !== "same-origin" && site !== "none") || (origin && !origins.has(origin))) {
        throw new ApiError("forbidden", "cross-site request refused: use the bord app, or an agent key")
      }
    }
    await next()
  })

  // Resolve who the request is, once, for our API and for board.
  app.use(async (c, next) => {
    c.set("deps", deps)
    const path = c.req.path
    const needsActor = path.startsWith("/api/") && !path.startsWith(`${AUTH_BASE_PATH}/`)
    c.set("actor", needsActor ? await deps.auth.authenticate(c.req.raw) : null)
    await next()
  })

  // Board's HTTP API, acting as the resolved actor. See board/identity.ts.
  const serveBoard = (c: { req: { raw: Request }; get(key: "actor"): AppEnv["Variables"]["actor"] }) =>
    deps.board.serve(c.req.raw, c.get("actor"))
  app.all(BOARD_BASE_PATH, serveBoard)
  app.all(`${BOARD_BASE_PATH}/*`, serveBoard)

  mountContract(app, handlers, { validateResponses: process.env.NODE_ENV !== "production" })

  app.notFound((c) => c.json(new ApiError("not_found", `no route ${c.req.method} ${c.req.path}`).toBody(), 404))
  app.onError((error, c) => {
    if (error instanceof ApiError) return c.json(error.toBody(), error.status as 400)
    console.error(error)
    return c.json(new ApiError("internal", "internal error").toBody(), 500)
  })
  return app
}

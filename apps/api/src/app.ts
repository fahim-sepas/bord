import { Hono } from "hono"
import { logger } from "hono/logger"
import { AUTH_BASE_PATH } from "./auth/index.ts"
import { BOARD_BASE_PATH } from "./board/index.ts"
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

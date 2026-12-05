import {
  type ParsedBody,
  type ParsedParams,
  type ParsedQuery,
  type RouteName,
  type RouteResponse,
  type Routes,
  routes,
} from "@bord/contracts"
import type { Context, Hono } from "hono"
import { z } from "zod"
import type { Actor } from "../auth/types.ts"
import { isAdmin } from "../auth/types.ts"
import type { AppEnv, Deps } from "../deps.ts"
import { ApiError } from "./errors.ts"

/**
 * Binds handlers to the contract's route table. Every route in
 * `@bord/contracts` is mounted: with its handler when one is registered,
 * otherwise as 501 `not_implemented` (after the access check, so the auth
 * story is already right). Params, query and body are parsed with the
 * contract's schemas before the handler runs; outside production the
 * response is checked against the contract too.
 *
 * A workstream implements routes by exporting a `Handlers` object from a file
 * under `src/routes/` and adding it to `src/routes/index.ts`.
 */
export type HandlerContext<N extends RouteName> = {
  /** Null only on `public` routes. */
  actor: Routes[N]["access"] extends "public" ? Actor | null : Actor
  params: ParsedParams<N>
  query: ParsedQuery<N>
  body: ParsedBody<N>
  deps: Deps
  c: Context<AppEnv>
}

/** Return the response data, or a raw Response (e.g. for SSE). */
export type Handler<N extends RouteName> = (ctx: HandlerContext<N>) => Promise<RouteResponse<N> | Response>

export type Handlers = { [N in RouteName]?: Handler<N> }

export function mountContract(app: Hono<AppEnv>, handlers: Handlers, options: { validateResponses: boolean }) {
  for (const name of Object.keys(routes) as RouteName[]) {
    const route = routes[name]
    const handler = handlers[name] as Handler<RouteName> | undefined
    const method = route.method.toLowerCase() as "get" | "post" | "patch" | "delete"

    app[method](route.path, async (c) => {
      const actor = c.get("actor")
      checkAccess(route.access, actor)
      if (!handler) throw new ApiError("not_implemented", `${name} (${route.method} ${route.path}) is not implemented yet`)

      const params = "params" in route ? parse(route.params, c.req.param(), "path params") : undefined
      const query = "query" in route ? parse(route.query, queryObject(c.req.queries()), "query") : undefined
      const body = "body" in route ? parse(route.body, await readJson(c), "body") : undefined

      const result = await handler({ actor: actor as Actor, params, query, body, deps: c.get("deps"), c } as never)
      if (result instanceof Response) return result
      const status = "status" in route ? route.status : 200
      if (options.validateResponses && !("stream" in route)) {
        const checked = route.response.safeParse(result)
        if (!checked.success) {
          throw new ApiError("internal", `${name}: response does not match the contract`, {
            details: checked.error.issues,
          })
        }
      }
      return c.json(result as object, status)
    })
  }
}

function checkAccess(access: string, actor: Actor | null) {
  if (access === "public") return
  if (!actor) throw new ApiError("unauthorized", "not signed in: sign in, or send an agent key (Authorization: Bearer bord_ak_…)")
  if (access === "person" && actor.kind !== "user") throw new ApiError("forbidden", "people only: agents can't do this")
  if (access === "admin" && !isAdmin(actor)) throw new ApiError("forbidden", "admins only")
}

function parse<T extends z.ZodType>(schema: T, input: unknown, where: string): z.output<T> {
  const result = schema.safeParse(input)
  if (!result.success) {
    throw new ApiError("bad_request", `invalid ${where}: ${z.prettifyError(result.error)}`, {
      details: result.error.issues,
    })
  }
  return result.data
}

/** `?a=1&b=2&b=3` → `{ a: "1", b: ["2", "3"] }` */
function queryObject(queries: Record<string, string[]>): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (const [key, values] of Object.entries(queries)) out[key] = values.length === 1 ? values[0]! : values
  return out
}

async function readJson(c: Context): Promise<unknown> {
  const text = await c.req.text()
  if (!text.trim()) return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new ApiError("bad_request", "body is not valid JSON")
  }
}

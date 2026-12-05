import type { Handlers } from "../http/router.ts"

export const VERSION = "0.0.1"

export const metaHandlers = {
  async health({ deps }) {
    try {
      const { applied } = await deps.board.backend.tables()
      return { ok: true, version: VERSION, board: { ok: applied !== null, schema: applied } }
    } catch {
      return { ok: true, version: VERSION, board: { ok: false, schema: null } }
    }
  },
} satisfies Handlers

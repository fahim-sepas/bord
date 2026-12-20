// Task claim tokens are secrets shown only once, on claim. Store them so the
// next command (complete, fail, block…) can send the proof without the caller
// having to keep track. One file per machine, 0600, keyed by API + identity.
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import type { CliConfig } from "./config.ts"

export type StoredClaim = {
  token: string
  epoch: number
  /** ISO timestamp of the lease's end. */
  until: string
  /** When the CLI saved it (for pruning/debugging). */
  savedAt: string
}

export type ClaimStore = {
  /** Absolute path of the backing file. */
  file: string
  get(taskId: string): StoredClaim | undefined
  set(
    taskId: string,
    claim: { token: string; epoch: number; until: string }
  ): void
  delete(taskId: string): void
  /** Stored, unexpired claims for this API and actor. */
  list(): Array<{ taskId: string; claim: StoredClaim }>
}

type ClaimsFile = {
  version: 1
  claims: Record<string, StoredClaim>
}

/** `$BORD_CLAIMS_FILE`, else `$XDG_STATE_HOME/bord/claims.json`, else ~/.local/state. */
export function defaultClaimsFile(
  env: Record<string, string | undefined>
): string {
  const override = env.BORD_CLAIMS_FILE?.trim()
  if (override) return override
  const stateHome =
    env.XDG_STATE_HOME?.trim() || join(homedir(), ".local", "state")
  return join(stateHome, "bord", "claims.json")
}

/** A stable, non-secret identity: the key itself is never written down. */
export function claimIdentity(config: CliConfig): string {
  if (config.userId) return `user:${config.userId}`
  if (config.agentKey) {
    const digest = createHash("sha256").update(config.agentKey).digest("hex")
    return `agent:${digest.slice(0, 12)}`
  }
  return "anonymous"
}

export type ClaimStoreOptions = {
  file: string
  url: string
  identity: string
  now?: () => number
}

export function createClaimStore(options: ClaimStoreOptions): ClaimStore {
  const { file, url, identity } = options
  const now = options.now ?? Date.now
  const prefix = `${url}|${identity}|`

  function read(): ClaimsFile {
    if (!existsSync(file)) return { version: 1, claims: {} }
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"))
      if (!isRecord(parsed) || !isRecord(parsed["claims"])) {
        return { version: 1, claims: {} }
      }
      const claims: Record<string, StoredClaim> = {}
      for (const [key, value] of Object.entries(parsed["claims"])) {
        const claim = toClaim(value)
        if (claim) claims[key] = claim
      }
      return { version: 1, claims }
    } catch {
      // A corrupt file shouldn't stop work; the next write replaces it.
      return { version: 1, claims: {} }
    }
  }

  function prune(data: ClaimsFile): ClaimsFile {
    const claims: Record<string, StoredClaim> = {}
    for (const [key, claim] of Object.entries(data.claims)) {
      const expires = Date.parse(claim.until)
      if (Number.isFinite(expires) && expires > now()) claims[key] = claim
    }
    return { version: 1, claims }
  }

  function write(data: ClaimsFile): void {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const temporary = `${file}.${process.pid}.tmp`
    writeFileSync(temporary, `${JSON.stringify(prune(data), null, 2)}\n`, {
      mode: 0o600,
    })
    try {
      renameSync(temporary, file)
    } catch (error) {
      rmSync(temporary, { force: true })
      throw error
    }
    try {
      chmodSync(file, 0o600)
    } catch {
      // Best effort on filesystems without POSIX modes.
    }
  }

  function key(taskId: string): string {
    return `${prefix}${taskId}`
  }

  return {
    file,
    get(taskId) {
      const data = prune(read())
      return data.claims[key(taskId)]
    },
    set(taskId, claim) {
      const data = read()
      data.claims[key(taskId)] = {
        token: claim.token,
        epoch: claim.epoch,
        until: claim.until,
        savedAt: new Date(now()).toISOString(),
      }
      write(data)
    },
    delete(taskId) {
      const data = read()
      const id = key(taskId)
      if (!(id in data.claims)) return
      delete data.claims[id]
      write(data)
    },
    list() {
      const data = prune(read())
      const result: Array<{ taskId: string; claim: StoredClaim }> = []
      for (const [id, claim] of Object.entries(data.claims)) {
        if (id.startsWith(prefix)) {
          result.push({ taskId: id.slice(prefix.length), claim })
        }
      }
      return result
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function toClaim(value: unknown): StoredClaim | null {
  if (!isRecord(value)) return null
  const token = value["token"]
  const epoch = value["epoch"]
  const until = value["until"]
  const savedAt = value["savedAt"]
  if (typeof token !== "string" || token === "") return null
  if (typeof epoch !== "number" || !Number.isInteger(epoch) || epoch < 0) {
    return null
  }
  if (typeof until !== "string" || !Number.isFinite(Date.parse(until)))
    return null
  return {
    token,
    epoch,
    until,
    savedAt: typeof savedAt === "string" ? savedAt : until,
  }
}

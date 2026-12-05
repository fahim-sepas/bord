import type { ClaimProof } from "@bord/contracts"

/**
 * Board hands the claim token out once, in the claim answer, and every later
 * call on the claim (complete, fail, block, renew, release) needs it back. We
 * keep the proofs of claims made in this browser here.
 */
const STORAGE_KEY = "bord.taskClaims"

type StoredClaim = ClaimProof & { until: string }

function read(): Record<string, StoredClaim> {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    return raw ? (JSON.parse(raw) as Record<string, StoredClaim>) : {}
  } catch {
    return {}
  }
}

function write(claims: Record<string, StoredClaim>) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(claims))
  } catch {
    // Storage blocked (private mode): the claim still works until reload.
  }
}

const memory: Record<string, StoredClaim> = {}

export function saveClaim(taskId: string, claim: StoredClaim) {
  memory[taskId] = claim
  write({ ...read(), [taskId]: claim })
}

export function getClaim(taskId: string): StoredClaim | null {
  return memory[taskId] ?? read()[taskId] ?? null
}

export function forgetClaim(taskId: string) {
  delete memory[taskId]
  const claims = read()
  delete claims[taskId]
  write(claims)
}

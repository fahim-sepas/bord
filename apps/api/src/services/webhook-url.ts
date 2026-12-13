import { lookup as dnsLookup } from "node:dns/promises"
import { isIP } from "node:net"

export type WebhookUrlOptions = {
  /** Override `BORD_WEBHOOK_ALLOW_PRIVATE` (defaults to `process.env.BORD_WEBHOOK_ALLOW_PRIVATE === "true"`). */
  allowPrivateUrls?: boolean
}

export function allowPrivateWebhookUrls(options: WebhookUrlOptions = {}): boolean {
  if (options.allowPrivateUrls !== undefined) return options.allowPrivateUrls
  return process.env.BORD_WEBHOOK_ALLOW_PRIVATE === "true"
}

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".")
  if (parts.length !== 4) return null
  const out: number[] = []
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null
    const n = Number(part)
    if (n < 0 || n > 255) return null
    out.push(n)
  }
  return out as [number, number, number, number]
}

function isPrivateIpv4([a, b, c]: [number, number, number, number]): boolean {
  if (a === 0) return true // 0.0.0.0/8 unspecified
  if (a === 10) return true // 10.0.0.0/8 RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT
  if (a === 127) return true // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12 RFC 1918
  if (a === 192 && b === 0 && c === 0) return true // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 168) return true // 192.168.0.0/16 RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15 benchmarking
  if (a >= 224) return true // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved / broadcast
  return false
}

function parseIpv6(raw: string): number[] | null {
  const withoutZone = raw.split("%")[0]!
  if (!withoutZone) return null
  let normalized = withoutZone
  const lastColon = normalized.lastIndexOf(":")
  if (lastColon !== -1 && normalized.includes(".")) {
    const v4 = parseIpv4(normalized.slice(lastColon + 1))
    if (!v4) return null
    const hi = ((v4[0] << 8) | v4[1]).toString(16)
    const lo = ((v4[2] << 8) | v4[3]).toString(16)
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`
  }
  const halves = normalized.split("::")
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(":") : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : []
  const missing = 8 - (left.length + right.length)
  if (halves.length === 1 && missing !== 0) return null
  if (halves.length === 2 && missing < 1) return null
  const groups = [...left, ...Array<string>(missing).fill("0"), ...right]
  if (groups.length !== 8) return null
  const words: number[] = []
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return null
    words.push(parseInt(group, 16))
  }
  return words
}

function isPrivateIpv6(w: number[]): boolean {
  const zero = (start: number, end: number) => {
    for (let i = start; i < end; i++) if (w[i] !== 0) return false
    return true
  }
  // :: (unspecified), ::1 (loopback), and ::/96 (IPv4-compatible)
  if (zero(0, 6)) {
    if (w[6] === 0 && (w[7] === 0 || w[7] === 1)) return true
    const embedded: [number, number, number, number] = [w[6]! >> 8, w[6]! & 0xff, w[7]! >> 8, w[7]! & 0xff]
    if (isPrivateIpv4(embedded)) return true
  }
  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (zero(0, 5) && w[5] === 0xffff) {
    const mapped: [number, number, number, number] = [w[6]! >> 8, w[6]! & 0xff, w[7]! >> 8, w[7]! & 0xff]
    return isPrivateIpv4(mapped)
  }
  // 64:ff9b::/96 (NAT64 well-known prefix)
  if (w[0] === 0x0064 && w[1] === 0xff9b && zero(2, 6)) {
    const nat64: [number, number, number, number] = [w[6]! >> 8, w[6]! & 0xff, w[7]! >> 8, w[7]! & 0xff]
    return isPrivateIpv4(nat64)
  }
  // fc00::/7 (unique local)
  if ((w[0]! & 0xfe00) === 0xfc00) return true
  // fe80::/10 (link-local)
  if ((w[0]! & 0xffc0) === 0xfe80) return true
  // fec0::/10 (deprecated site-local)
  if ((w[0]! & 0xffc0) === 0xfec0) return true
  // ff00::/8 (multicast)
  if ((w[0]! & 0xff00) === 0xff00) return true
  return false
}

export function isPrivateIp(ip: string): boolean {
  const v4 = parseIpv4(ip)
  if (v4) return isPrivateIpv4(v4)
  const v6 = parseIpv6(ip)
  if (v6) return isPrivateIpv6(v6)
  return false
}

function isBlockedHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname === "metadata.google.internal"
  )
}

export type WebhookUrlCheck =
  | { ok: true; url: URL; hostname: string }
  | { ok: false; reason: string }

/**
 * Validates a webhook URL's protocol and host against SSRF targets (loopback,
 * private, link-local, metadata, and unspecified addresses).
 */
export function checkWebhookUrl(rawUrl: string, options: WebhookUrlOptions = {}): WebhookUrlCheck {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return { ok: false, reason: "invalid webhook URL" }
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: `unsupported webhook protocol ${url.protocol}: only http: and https: are allowed` }
  }
  let host = url.hostname.toLowerCase()
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1)
  const normalized = host.replace(/\.+$/, "")
  if (!normalized) return { ok: false, reason: "webhook URL has no host" }

  if (!allowPrivateWebhookUrls(options)) {
    if (isBlockedHostname(normalized)) {
      return { ok: false, reason: `webhook host ${normalized} is not allowed: private or local addresses are blocked` }
    }
    const bare = normalized.split("%")[0]!
    if (isIP(bare) !== 0 && isPrivateIp(bare)) {
      return {
        ok: false,
        reason: `webhook address ${normalized} is not allowed: private, loopback, or link-local addresses are blocked`,
      }
    }
  }
  return { ok: true, url, hostname: normalized }
}

export type HostLookup = (hostname: string) => Promise<{ address: string }[]>

/**
 * Resolves `hostname` via DNS and checks that none of its addresses fall in a
 * private, loopback, link-local, metadata, or unspecified range.
 */
export async function checkResolvedWebhookHost(
  hostname: string,
  lookup: HostLookup = (h) => dnsLookup(h, { all: true, verbatim: true })
): Promise<{ ok: true } | { ok: false; reason: string; blocked: boolean }> {
  const bare = hostname.split("%")[0]!
  if (isIP(bare) !== 0) {
    if (isPrivateIp(bare)) {
      return {
        ok: false,
        reason: `webhook address ${hostname} is blocked: private, loopback, or link-local addresses are not allowed`,
        blocked: true,
      }
    }
    return { ok: true }
  }
  const records = await lookup(hostname)
  if (records.length === 0) {
    return { ok: false, reason: `could not resolve webhook host ${hostname}`, blocked: false }
  }
  for (const record of records) {
    if (isPrivateIp(record.address)) {
      return {
        ok: false,
        reason: `webhook host ${hostname} resolved to blocked address ${record.address}`,
        blocked: true,
      }
    }
  }
  return { ok: true }
}

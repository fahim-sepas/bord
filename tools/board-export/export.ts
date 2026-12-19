#!/usr/bin/env node
/**
 * One-time exporter for a bord deployment that still uses @vercel/board 0.64.0.
 *
 * This script is intentionally outside the pnpm workspace and has no runtime
 * dependency from bord's packages. It loads @vercel/board from:
 *   --package-dir <dir>                 (a directory containing node_modules or package dir)
 *   tools/board-export/node_modules     (if installed there out of workspace)
 *   apps/api/node_modules               (temporary pre-removal / fixture use)
 * or BOARD_PACKAGE_DIR. It only reads the board through the pinned package and
 * writes one JSON snapshot atomically.
 */
import { createRequire } from "node:module"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, "../..")

function usage() {
  return `Usage: node tools/board-export/export.ts --database-url <postgres url> --out <snapshot.json> [--package-dir <dir>]`
}

function parseArgs(argv) {
  const out = {
    databaseUrl: process.env.BOARD_SOURCE_URL,
    output: undefined,
    packageDir: process.env.BOARD_PACKAGE_DIR,
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--database-url") out.databaseUrl = argv[++i]
    else if (arg === "--out") out.output = argv[++i]
    else if (arg === "--package-dir") out.packageDir = argv[++i]
    else if (arg === "--help" || arg === "-h") out.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return out
}

async function resolveBoardPackage(explicitDir) {
  const require = createRequire(import.meta.url)
  const candidates = []
  if (explicitDir) {
    const base = resolve(explicitDir)
    candidates.push(base)
    candidates.push(join(base, "node_modules/@vercel/board"))
  }
  candidates.push(join(here, "node_modules/@vercel/board"))
  candidates.push(join(repoRoot, "apps/api/node_modules/@vercel/board"))
  candidates.push(join(repoRoot, "apps/worker/node_modules/@vercel/board"))
  candidates.push(join(process.cwd(), "node_modules/@vercel/board"))

  for (const dir of candidates) {
    try {
      const pkgPath = join(dir, "package.json")
      const pkg = JSON.parse(await readFile(pkgPath, "utf8"))
      if (pkg.name !== "@vercel/board") continue
      if (pkg.version !== "0.64.0") {
        throw new Error(`board exporter expects @vercel/board 0.64.0, found ${pkg.version} at ${pkgPath}`)
      }
      return { dir, pkg }
    } catch (error) {
      if (error && error.code === "ENOENT") continue
      throw error
    }
  }

  // Last resort: let Node resolve a package installed in an ancestor directory.
  try {
    const pkgPath = require.resolve("@vercel/board/package.json", { paths: [here, repoRoot, process.cwd()] })
    const dir = dirname(pkgPath)
    const pkg = JSON.parse(await readFile(pkgPath, "utf8"))
    if (pkg.version !== "0.64.0") {
      throw new Error(`board exporter expects @vercel/board 0.64.0, found ${pkg.version} at ${pkgPath}`)
    }
    return { dir, pkg }
  } catch {
    throw new Error(
      "Could not find @vercel/board 0.64.0. Install it beside tools/board-export (npm install --prefix tools/board-export) or pass --package-dir <dir>."
    )
  }
}

function exportEntry(pkg, name) {
  const entry = pkg.exports?.[name]
  if (typeof entry === "string") return entry
  if (entry && typeof entry === "object") {
    return entry.node ?? entry.default ?? entry.import ?? Object.values(entry)[0]
  }
  throw new Error(`@vercel/board package has no export ${name}`)
}

async function loadBoard(packageDir) {
  const { dir, pkg } = await resolveBoardPackage(packageDir)
  const indexRel = exportEntry(pkg, ".")
  const backendRel = exportEntry(pkg, "./backend-postgres")
  const boardModule = await import(pathToFileURL(join(dir, indexRel)).href)
  const backendModule = await import(pathToFileURL(join(dir, backendRel)).href)
  return {
    board: boardModule.board,
    postgres: backendModule.postgres,
    version: pkg.version,
  }
}

async function fetchEvents(team) {
  const events = []
  const seen = new Set()
  let after = "0"
  let cursor = "0"
  for (let page = 0; page < 1_000_000; page++) {
    const result = await team.poll({ after, wait: 0, all: true })
    for (const event of result.events) {
      if (seen.has(event.cursor)) continue
      seen.add(event.cursor)
      events.push(event)
    }
    const next = result.cursor
    if (!next || next === after) break
    if (/^\d+$/.test(after) && /^\d+$/.test(next) && BigInt(next) <= BigInt(after)) break
    after = next
    cursor = next
    // Even an empty page continues while the cursor advances (empty filtered pages).
  }
  return { events, cursor }
}

async function fetchChannels(team) {
  const channels = []
  let after
  for (let page = 0; page < 100_000; page++) {
    const result = await team.channels({ limit: 500, ...(after ? { after } : {}) })
    channels.push(...result.channels)
    if (!result.next || result.next === after) break
    after = result.next
  }
  return channels
}

async function fetchMessages(team, channel) {
  const messages = []
  let after = "0"
  for (let page = 0; page < 100_000; page++) {
    const result = await team.channel(channel).messages({ after, limit: 500 })
    messages.push(...result.messages)
    const last = result.cursor ?? result.messages.at(-1)?.id
    if (!last || last === after) break
    after = last
  }
  return messages
}

async function fetchThreads(team, channel) {
  const threads = []
  const seen = new Set()
  let before
  for (let page = 0; page < 100_000; page++) {
    const result = await team.threads({ channel, limit: 500, ...(before ? { before } : {}) })
    for (const thread of result.threads) {
      if (!thread.message || seen.has(thread.message.id)) continue
      seen.add(thread.message.id)
      threads.push({
        channel,
        rootId: thread.message.id,
        replies: thread.replies,
        lastId: thread.last?.id ?? null,
      })
    }
    if (!result.older || result.older === before) break
    before = result.older
  }
  return threads
}

async function fetchTasks(team, channel) {
  const tasks = []
  const seen = new Set()
  let after
  for (let page = 0; page < 100_000; page++) {
    const query = { channel, state: "all", limit: 200, ...(after ? { after } : {}) }
    const result = await team.tasks.list(query)
    for (const task of result.tasks) {
      if (!task.message || seen.has(task.message.id)) continue
      seen.add(task.message.id)
      tasks.push(task)
    }
    if (!result.cursor || result.cursor === after) break
    after = result.cursor
  }
  return tasks
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(usage())
    return
  }
  if (!args.databaseUrl) throw new Error("Set BOARD_SOURCE_URL or provide --database-url")
  if (!args.output) throw new Error("--out is required")
  const { board, postgres, version } = await loadBoard(args.packageDir)
  const blob = {
    async put() {},
    async get() {
      return null
    },
  }
  const backend = postgres({
    connectionString: args.databaseUrl,
    blob,
    max: 4,
    autoMigrate: false,
  })
  const team = board({
    backend,
    // The handle itself acts as board's own code; requests are never served here.
    authenticate: () => null,
  })

  try {
    const [channels, eventResult] = await Promise.all([fetchChannels(team), fetchEvents(team)])
    const events = eventResult.events
    const eventChannelSet = new Set()
    for (const event of events) {
      if (event.message?.channel) eventChannelSet.add(event.message.channel)
    }
    const channelNames = [...new Set([...channels.map((c) => c.path), ...eventChannelSet])].sort()

    const messages = []
    const messageById = new Map()
    const threads = []
    const tasks = []
    const taskIds = new Set()
    const checksWarnings = []
    for (const channel of channelNames) {
      const channelMessages = await fetchMessages(team, channel)
      for (const message of channelMessages) {
        if (messageById.has(message.id)) continue
        messageById.set(message.id, message)
        messages.push(message)
      }
      try {
        threads.push(...(await fetchThreads(team, channel)))
      } catch (error) {
        checksWarnings.push(`could not list threads for channel ${channel}: ${String(error?.message ?? error)}`)
      }
      try {
        for (const task of await fetchTasks(team, channel)) {
          if (taskIds.has(task.message.id)) continue
          taskIds.add(task.message.id)
          tasks.push(task)
        }
      } catch (error) {
        checksWarnings.push(`could not list tasks for channel ${channel}: ${String(error?.message ?? error)}`)
      }
    }

    let schedules = []
    try {
      schedules = await team.schedules({ all: true })
    } catch (error) {
      checksWarnings.push(`could not list schedules: ${String(error?.message ?? error)}`)
    }
    let actors = []
    try {
      actors = await team.actors()
    } catch (error) {
      checksWarnings.push(`could not list actors: ${String(error?.message ?? error)}`)
    }

    // Cross-check the event feed against the current projections.
    const postedIds = new Set()
    const taskCreatedIds = new Set()
    for (const event of events) {
      if (event.type === "message.posted" && event.message?.id) postedIds.add(event.message.id)
      if (event.type === "task.created") {
        const id = event.message?.id ?? event.payload?.id
        if (typeof id === "string") taskCreatedIds.add(id)
      }
    }
    const missingMessageEvents = messages.map((m) => m.id).filter((id) => !postedIds.has(id))
    const missingTaskEvents = tasks.map((t) => t.message.id).filter((id) => !taskCreatedIds.has(id))
    const rootIds = new Set(messages.filter((m) => m.re === null).map((m) => m.id))
    const threadRootIds = new Set(threads.map((t) => t.rootId))
    const threadRootsMissingMessages = [...threadRootIds].filter((id) => !rootIds.has(id))
    const messageRootsMissingThreads = [...rootIds].filter((id) => !threadRootIds.has(id))
    const messagesByChannel = new Map()
    for (const message of messages) {
      const list = messagesByChannel.get(message.channel) ?? []
      list.push(message)
      messagesByChannel.set(message.channel, list)
    }
    const channelCountMismatches = []
    for (const channel of channels) {
      if (typeof channel.messages !== "number") continue
      const actual = messagesByChannel.get(channel.path)?.length ?? 0
      if (channel.messages !== actual) {
        channelCountMismatches.push({ channel: channel.path, indexed: channel.messages, exported: actual })
      }
    }
    if (missingMessageEvents.length > 0) {
      checksWarnings.push(
        `current messages missing from event feed (${missingMessageEvents.length}): ${missingMessageEvents.slice(0, 20).join(",")}`
      )
    }
    if (missingTaskEvents.length > 0) {
      checksWarnings.push(
        `current tasks missing from event feed (${missingTaskEvents.length}): ${missingTaskEvents.slice(0, 20).join(",")}`
      )
    }
    if (threadRootsMissingMessages.length > 0) {
      checksWarnings.push(
        `thread roots missing from current messages (${threadRootsMissingMessages.length}): ${threadRootsMissingMessages.slice(0, 20).join(",")}`
      )
    }
    if (messageRootsMissingThreads.length > 0) {
      checksWarnings.push(
        `current roots missing from threads list (${messageRootsMissingThreads.length}): ${messageRootsMissingThreads.slice(0, 20).join(",")}`
      )
    }
    for (const mismatch of channelCountMismatches) {
      checksWarnings.push(
        `channel ${mismatch.channel} indexed ${mismatch.indexed} messages but exported ${mismatch.exported}`
      )
    }
    const pendingSchedules = schedules.filter((s) => s.state === "pending")
    if (pendingSchedules.length > 0) {
      checksWarnings.push(
        `${pendingSchedules.length} pending schedule(s) are included for reporting only and will not be migrated`
      )
    }
    // Verified against @vercel/board 0.64.0 dist/local-CUEoeVn7.mjs:
    //   dataKey = (id) => `board/attachments/${id}`
    //   writeUpload() calls blob.put(dataKey(id), bytes, metadata.type)
    // Metadata is stored next to it at `board/attachments/${id}.json`.
    const attachmentIds = new Set()
    let attachmentCount = 0
    for (const message of messages) {
      for (const attachment of message.attachments ?? []) {
        attachmentCount++
        if (attachmentIds.has(attachment.id)) {
          checksWarnings.push(`attachment ${attachment.id} appears on more than one message`)
        }
        attachmentIds.add(attachment.id)
      }
    }

    // Historical feed pages carry each message as it was at that event, even
    // if it is now deleted. Keep the event metadata for audit but redact
    // content for messages whose current state is a tombstone, so the snapshot
    // and any history built from it do not republish deleted content.
    const deletedIds = new Set(messages.filter((m) => m.deleted).map((m) => m.id))
    for (const event of events) {
      if (event.message && (event.message.deleted || event.type === "message.deleted")) deletedIds.add(event.message.id)
    }
    function redact(msg) {
      if (!msg || !deletedIds.has(msg.id)) return msg
      return {
        id: msg.id,
        channel: msg.channel,
        re: msg.re,
        replyTo: msg.replyTo,
        createdAt: msg.createdAt,
        editedAt: msg.editedAt,
        by: msg.by,
        version: msg.version,
        text: "",
        labels: {},
        attachments: [],
        deleted: true,
      }
    }
    const cleanEvents = events.map((event) => {
      if (!deletedIds.has(event.message?.id ?? String(event.payload?.id))) return event
      return { ...event, message: redact(event.message), payload: { id: event.message?.id ?? event.payload?.id } }
    })

    const snapshot = {
      format: "bord-board-export",
      version: 1,
      exportedAt: new Date().toISOString(),
      source: {
        package: "@vercel/board",
        version,
        boardCursor: eventResult.cursor,
      },
      cursor: eventResult.cursor,
      channels,
      events: cleanEvents,
      messages: messages.map(redact),
      tasks: tasks.filter((t) => !deletedIds.has(t.message.id)).map((t) => ({ ...t, last: redact(t.last) })),
      threads,
      schedules,
      actors,
      checks: {
        counts: {
          channels: channels.length,
          events: events.length,
          messages: messages.length,
          tasks: tasks.length,
          threads: threads.length,
          schedules: schedules.length,
          pendingSchedules: pendingSchedules.length,
          actors: actors.length,
          attachments: attachmentCount,
        },
        attachmentObjectKey: "board/attachments/<attachment-id>",
        attachmentMetadataKey: "board/attachments/<attachment-id>.json",
        missingMessageEvents,
        missingTaskEvents,
        threadRootsMissingMessages,
        messageRootsMissingThreads,
        channelCountMismatches,
        warnings: checksWarnings,
      },
    }

    const outPath = resolve(args.output)
    await mkdir(dirname(outPath), { recursive: true })
    const tempPath = `${outPath}.tmp-${process.pid}`
    await writeFile(tempPath, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600, flag: "wx" })
    await rename(tempPath, outPath)
    console.log(
      `exported ${snapshot.checks.counts.events} events, ${snapshot.checks.counts.messages} messages, ${snapshot.checks.counts.tasks} tasks, ${snapshot.checks.counts.schedules} schedules to ${outPath}`
    )
    if (checksWarnings.length > 0) {
      console.error(`exporter cross-check reported ${checksWarnings.length} warning(s):`)
      for (const warning of checksWarnings) console.error(`  - ${warning}`)
    }
  } finally {
    await backend.close()
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error)
  process.exitCode = 1
})

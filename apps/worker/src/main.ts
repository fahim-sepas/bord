/**
 * bord worker (later phase). Will own: board watchers (derived issue state,
 * needs-input, inbox items), webhook delivery from bord.event_log, GitLab and
 * Mattermost processing, and reconciling board's in-process timers on start.
 * For now it only proves the app boots.
 */
console.log("worker started")

const keepAlive = setInterval(() => {}, 1 << 30)
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    clearInterval(keepAlive)
    console.log(`worker stopping (${signal})`)
    process.exit(0)
  })
}

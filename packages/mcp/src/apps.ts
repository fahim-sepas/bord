// MCP Apps (SEP-1865): interactive views that MCP hosts such as T3 Code, Claude
// and VS Code render below a tool call. A tool opts in with `_meta.ui.resourceUri`;
// the host reads that `ui://` resource (HTML, `text/html;profile=mcp-app`) and
// mounts it in a sandboxed iframe that talks back over postMessage JSON-RPC.
// Hosts without MCP Apps ignore the metadata and keep using the text content.
import { readFileSync } from "node:fs"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"

/** The MIME type hosts look for on an MCP App resource. */
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app"
/** Older hosts read this flat key instead of `_meta.ui.resourceUri`. */
const LEGACY_RESOURCE_URI_KEY = "ui/resourceUri"

export type BordAppView = "pulse" | "issue" | "tasks"

export const BORD_APP_URIS: Record<BordAppView, string> = {
  pulse: "ui://bord/pulse.html",
  issue: "ui://bord/issue.html",
  tasks: "ui://bord/tasks.html",
}

const VIEW_TITLES: Record<BordAppView, string> = {
  pulse: "bord fleet pulse",
  issue: "bord issue card",
  tasks: "bord task list",
}

let template: string | undefined
function appTemplate(): string {
  template ??= readFileSync(
    new URL("./apps/bord-app.html", import.meta.url),
    "utf8"
  )
  return template
}

/** The view's HTML with its config inlined (no network: the iframe gets no CSP allowances). */
export function renderBordApp(view: BordAppView, webUrl: string): string {
  const config = JSON.stringify({ view, webUrl }).replace(/</g, "\\u003c")
  return appTemplate().replace(
    /\/\*__BORD_CONFIG__\*\/\{[^<]*?\}(?=<\/script>)/,
    config
  )
}

/** Tool `_meta` that points a host at a view; spread it into `registerTool`'s config. */
export function appToolMeta(view: BordAppView): {
  _meta: Record<string, unknown>
} {
  const resourceUri = BORD_APP_URIS[view]
  return {
    _meta: { ui: { resourceUri }, [LEGACY_RESOURCE_URI_KEY]: resourceUri },
  }
}

/** Register the three view resources on `server`. */
export function registerBordApps(server: McpServer, webUrl: string): void {
  for (const view of Object.keys(BORD_APP_URIS) as BordAppView[]) {
    const uri = BORD_APP_URIS[view]
    server.registerResource(
      `bord-app-${view}`,
      uri,
      {
        title: VIEW_TITLES[view],
        description: `Interactive ${VIEW_TITLES[view]} for MCP Apps hosts.`,
        mimeType: MCP_APP_MIME_TYPE,
      },
      () => ({
        contents: [
          {
            uri,
            mimeType: MCP_APP_MIME_TYPE,
            text: renderBordApp(view, webUrl),
            // The view draws its own surface; it needs no network, frames or permissions.
            _meta: { ui: { prefersBorder: true, csp: {} } },
          },
        ],
      })
    )
  }
}

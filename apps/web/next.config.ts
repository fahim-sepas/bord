import type { NextConfig } from "next"

/**
 * Where the bord api listens. The web app has no API routes of its own: every
 * `/api/*` request is proxied to the same origin.
 */
const apiUrl = (process.env.BORD_API_URL ?? "http://localhost:4000").replace(
  /\/+$/,
  ""
)

const standalone = process.env.BORD_STANDALONE === "1"
const nextConfig: NextConfig = {
  ...(standalone && {
    output: "standalone",
    outputFileTracingRoot: new URL("../..", import.meta.url).pathname,
  }),
  transpilePackages: ["@bord/contracts", "@bord/sdk"],
  async rewrites() {
    // In Compose only Caddy forwards API requests and sets the client IP.
    if (standalone) return []
    return {
      beforeFiles: [
        { source: "/api/:path*", destination: `${apiUrl}/api/:path*` },
      ],
      afterFiles: [],
      fallback: [],
    }
  },
}

export default nextConfig

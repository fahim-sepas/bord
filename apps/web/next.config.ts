import type { NextConfig } from "next"

/**
 * Where the bord api listens. The web app has no API routes of its own: every
 * `/api/*` request (our REST API under `/api/v1`, and board at `/api/board`)
 * is proxied there, so the browser talks to one origin and needs no CORS.
 */
const apiUrl = (process.env.BORD_API_URL ?? "http://localhost:4000").replace(
  /\/+$/,
  ""
)

const nextConfig: NextConfig = {
  transpilePackages: ["@bord/contracts", "@bord/sdk"],
  async rewrites() {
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

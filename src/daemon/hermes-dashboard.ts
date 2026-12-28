// Hermes web dashboard daemon mount (loopback only). Binds the pure
// dashboard fetch handler (features/hermes-web-dashboard.ts) with real
// deps defaulted from the dataDir: state-db sessions, confined files root,
// masked config, env NAMES only, and read-only API handlers over the
// on-disk stores. Token floor lives in the handler itself (no token
// configured -> every route 401s).

import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import {
  createHermesDashboardFetchHandler,
  HERMES_DASHBOARD_ROUTES,
  type HermesWebDashboardDeps,
} from "../features/hermes-web-dashboard.ts"
import { hermesRootDir } from "../features/hermes-profiles.ts"
import {
  makeProfileScope,
  openHermesPersistenceReader,
  storeLocation,
} from "../features/hermes-state-db.ts"
import { HermesCronStore } from "../features/hermes-cron-store.ts"
import { HERMES_PROVIDER_PROFILES } from "../features/hermes-provider-profiles.ts"

export interface HermesDashboardDaemonDeps extends HermesWebDashboardDeps {
  env?: NodeJS.ProcessEnv
}

export interface HermesDashboardDaemonHandle {
  port: number
  hostname: string
  url: string
  close(): Promise<void>
}

function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1"
}

function readJsonSafe(path: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

export function createHermesDashboardApiHandlers(deps: {
  dataDir: string
  env: NodeJS.ProcessEnv
}): NonNullable<HermesWebDashboardDeps["apiHandlers"]> {
  const hermesHome = hermesRootDir(deps.dataDir)
  return {
    "/api/system": async () => ({
      status: 200,
      body: {
        service: "hermes-dashboard",
        routes: HERMES_DASHBOARD_ROUTES.length,
        providers: HERMES_PROVIDER_PROFILES.length,
        uptimeSeconds: Math.round(process.uptime()),
      },
    }),
    "/api/analytics": async () => {
      const pairing = readJsonSafe(join(hermesHome, "gateway", "pairing.json"))
      return {
        status: 200,
        body: {
          pairingPending: Array.isArray(pairing["records"]) ? pairing["records"].length : 0,
          pairingApproved: Array.isArray(pairing["approved"]) ? pairing["approved"].length : 0,
        },
      }
    },
    "/api/models": async () => ({
      status: 200,
      body: { providers: HERMES_PROVIDER_PROFILES.map((p) => ({ id: p.id, wire: p.wire, authMode: p.authMode })) },
    }),
    "/api/cron": async () => {
      try {
        const store = new HermesCronStore(hermesHome)
        const result = store.listJobs()
        return { status: 200, body: { jobs: result.ok ? result.value : [] } }
      } catch {
        return { status: 200, body: { jobs: [] } }
      }
    },
    "/api/skills": async () => {
      const roots = [join(hermesHome, "skills"), join(deps.dataDir, "..", "assets", "skills-hermes")]
      const names: string[] = []
      for (const root of roots) {
        try {
          if (!existsSync(root)) continue
          for (const entry of readdirSync(root, { withFileTypes: true })) {
            if (entry.isDirectory()) names.push(entry.name)
          }
        } catch {
          // unreadable roots contribute no names
        }
      }
      return { status: 200, body: { skills: [...new Set(names)].sort() } }
    },
    "/api/plugins": async () => ({ status: 200, body: { plugins: [] } }),
    "/api/mcp": async () => ({ status: 200, body: { servers: [] } }),
    "/api/channels": async () => ({
      status: 200,
      body: {
        envConfigured: ["TELEGRAM_BOT_TOKEN", "DISCORD_BOT_TOKEN", "SLACK_BOT_TOKEN", "MATRIX_ACCESS_TOKEN", "MATTERMOST_TOKEN", "LINE_CHANNEL_ACCESS_TOKEN", "WHATSAPP_CLOUD_ACCESS_TOKEN", "NTFY_TOKEN", "TWILIO_AUTH_TOKEN", "TEAMS_CLIENT_SECRET"]
          .filter((name) => (deps.env[name] ?? "") !== ""),
      },
    }),
    "/api/webhooks": async () => {
      const receipts = readJsonSafe(join(hermesHome, "webhooks", "receipts.json"))
      return { status: 200, body: { receipts: Object.keys(receipts).length } }
    },
    "/api/pairing": async () => {
      const pairing = readJsonSafe(join(hermesHome, "gateway", "pairing.json"))
      const records = Array.isArray(pairing["records"]) ? pairing["records"] : []
      const approved = Array.isArray(pairing["approved"]) ? pairing["approved"] : []
      return {
        status: 200,
        body: {
          pending: records.map((r) => {
            const rec = r !== null && typeof r === "object" ? (r as Record<string, unknown>) : {}
            return { platform: rec["platform"], userId: rec["userId"], expiresAtMs: rec["expiresAtMs"] }
          }),
          approved: approved.map((r) => {
            const rec = r !== null && typeof r === "object" ? (r as Record<string, unknown>) : {}
            return { platform: rec["platform"], userId: rec["userId"] }
          }),
        },
      }
    },
    "/api/profiles": async () => {
      const profilesRoot = join(hermesHome, "profiles")
      let names: string[] = []
      try {
        names = existsSync(profilesRoot) ? readdirSync(profilesRoot).sort() : []
      } catch {
        names = []
      }
      return { status: 200, body: { profiles: ["default", ...names] } }
    },
    "/api/logs": async () => ({ status: 200, body: { lines: [] } }),
    "/api/docs": async () => ({ status: 200, body: { routes: HERMES_DASHBOARD_ROUTES } }),
    "/api/chat/message": async () => ({
      status: 503,
      body: { error: "dashboard_chat_turn_runner_missing", detail: "dashboard chat requires a turn runner dep; standalone daemon refuses by name instead of faking a turn" },
    }),
  }
}

export function createHermesDashboardDaemonDeps(deps: {
  dataDir: string
  env?: NodeJS.ProcessEnv
  cwd?: string
}): HermesWebDashboardDeps {
  const env = deps.env ?? process.env
  const hermesHome = hermesRootDir(deps.dataDir)
  return {
    authToken: env["HERMES_DASHBOARD_TOKEN"] ?? env["HERMES_API_SERVER_KEY"] ?? "",
    filesRoot: hermesHome,
    envNames: Object.keys(env).filter((name) => name.startsWith("HERMES_") || name.endsWith("_API_KEY") || name.endsWith("_TOKEN")),
    config: undefined,
    listSessions: async () => {
      try {
        const scope = makeProfileScope(hermesHome)
        if (!existsSync(storeLocation(scope))) return []
        const handle = openHermesPersistenceReader(scope)
        try {
          return handle.listSessions({ limit: 50 }).map((r) => ({ id: r["id"], title: r["title"], updatedAtMs: r["time_updated"] ?? r["updated_at"] }))
        } finally {
          handle.close()
        }
      } catch {
        return []
      }
    },
    apiHandlers: createHermesDashboardApiHandlers({ dataDir: deps.dataDir, env }),
  }
}

/** Starts the loopback dashboard server. Lead wires into server.ts. */
export function startHermesDashboardDaemon(opts: {
  dataDir: string
  env?: NodeJS.ProcessEnv
  cwd?: string
  port?: number
  hostname?: string
  deps?: HermesWebDashboardDeps
} = { dataDir: "" }): HermesDashboardDaemonHandle {
  const hostname = opts.hostname ?? "127.0.0.1"
  if (!isLoopbackHost(hostname)) {
    throw new Error(`refusing to bind non-loopback host '${hostname}' for the Hermes dashboard daemon; loopback only`)
  }
  const port = opts.port ?? 0
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("port must be an integer in 0..65535")
  }
  const deps = opts.deps ?? createHermesDashboardDaemonDeps({ dataDir: opts.dataDir, env: opts.env, cwd: opts.cwd })
  const fetchHandler = createHermesDashboardFetchHandler(deps)
  const server = Bun.serve({
    hostname,
    port,
    fetch: (req: Request) => fetchHandler(req),
  })
  const actualPort = server.port ?? port
  return {
    port: actualPort,
    hostname,
    url: `http://${hostname}:${actualPort}`,
    async close(): Promise<void> {
      server.stop(true)
    },
  }
}


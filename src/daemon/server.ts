import { loadRegistry } from "./registry.ts"
import { ackDelivery, enqueueDelivery, listDeliveries, pendingCount } from "./queue.ts"
import { handleDoriDaemonRoute, type DoriTimersStatusSource } from "./dori-timers.ts"
import { handleMessengerDaemonRoute, type MessengerLoopsHandle } from "./messenger-loops.ts"
import { handlePushRoute } from "./push.ts"
import { handlePushNotifyRoute, type PushDeliveryHandle } from "./push-sender.ts"

export interface StartDeviceDaemonOptions {
  agentDir: string
  /**
   * Effective (post-migration) canonical dataDir threaded into the push
   * and dori routes. Absent keeps the pre-existing route-local derivation.
   */
  dataDir?: string
  port?: number
  host?: string
  allowLan?: boolean
  timers?: unknown
  messenger?: unknown
  /**
   * Shared secret an external messenger bridge must present in the
   * x-omo-webhook-secret header to POST /messenger/inbound/<platform>.
   * Absent reads OMO_MESSENGER_WEBHOOK_SECRET from the environment at
   * request time; absent there too means the loopback bind is the only
   * boundary (documented, never silently LAN-exposed without a secret is
   * the caller's choice via allowLan).
   */
  messengerWebhookSecret?: string
  /**
   * Live push delivery deps (see push-sender.ts createPushDelivery): the
   * sender port and VAPID posture behind POST /push/notify and
   * GET /push/status. Absent means push delivery is not configured and
   * /push/notify refuses honestly with sender_not_configured.
   */
  push?: unknown
}

export interface DeviceDaemonHandle {
  baseUrl: string
  port: number
  close(): Promise<void>
  socketPath?: string
}

const MAX_BODY_BYTES = 1_048_576

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase()
  return normalized === "localhost" || normalized === "::1" || normalized === "[::1]" || normalized.startsWith("127.")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status })
}

function errorResponse(message: string, status: number): Response {
  return jsonResponse({ error: message }, status)
}

function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : "internal error"
  const oneLine = raw.replace(/\s+/g, " ").trim().slice(0, 200)
  return oneLine === "" ? "internal error" : oneLine
}

function displayHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
}

async function handleRequest(
  req: Request,
  agentDir: string,
  timers?: unknown,
  messenger?: unknown,
  dataDir?: string,
  messengerWebhookSecret?: string,
  push?: unknown,
): Promise<Response> {
  const url = new URL(req.url)
  const path = url.pathname.length > 1 && url.pathname.endsWith("/") ? url.pathname.slice(0, -1) : url.pathname
  const method = req.method.toUpperCase()

  if (path === "/status") {
    if (method !== "GET") return errorResponse("method not allowed", 405)
    return jsonResponse({ ok: true, devices: loadRegistry(agentDir).length, queued: pendingCount(agentDir) })
  }

  if (path === "/devices") {
    if (method !== "GET") return errorResponse("method not allowed", 405)
    return jsonResponse(loadRegistry(agentDir))
  }

  if (path === "/deliveries") {
    if (method === "GET") {
      const deviceID = url.searchParams.get("deviceID") ?? url.searchParams.get("deviceId") ?? undefined
      return jsonResponse(listDeliveries(agentDir, deviceID === "" ? undefined : deviceID))
    }
    if (method === "POST") {
      const text = await req.text()
      if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) return errorResponse("body too large", 413)
      let parsed: unknown
      try {
        parsed = JSON.parse(text) as unknown
      } catch {
        return errorResponse("invalid JSON body", 400)
      }
      if (!isRecord(parsed)) return errorResponse("body must be an object with envelope", 400)
      const envelope = parsed["envelope"]
      if (!isRecord(envelope)) return errorResponse("envelope must be an object", 400)
      const id = enqueueDelivery(agentDir, envelope)
      return jsonResponse({ id }, 201)
    }
    return errorResponse("method not allowed", 405)
  }

  const ackMatch = /^\/deliveries\/([^/]+)\/ack$/.exec(path)
  if (ackMatch) {
    if (method !== "POST") return errorResponse("method not allowed", 405)
    let id = ackMatch[1] ?? ""
    try {
      id = decodeURIComponent(id)
    } catch {
      return errorResponse("delivery not found", 404)
    }
    if (!ackDelivery(agentDir, id)) return errorResponse("delivery not found", 404)
    return jsonResponse({ ok: true, id: id.endsWith(".json") ? id.slice(0, -".json".length) : id })
  }

  if (path === "/dori/status" || path === "/dori/inbox" || path === "/mesh/status") {
    let parsedBody: unknown
    if (method === "POST") {
      const text = await req.text()
      if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) return errorResponse("body too large", 413)
      try {
        parsedBody = JSON.parse(text) as unknown
      } catch {
        return errorResponse("invalid JSON body", 400)
      }
    }
    const routed = handleDoriDaemonRoute(
      path,
      method,
      {
        agentDir,
        timers: timers as DoriTimersStatusSource | undefined,
        // Threaded only when the daemon owns an effective dataDir: with
        // none, the route keeps its agentDir-only derivation unchanged.
        ...(dataDir !== undefined ? { dataDir, env: process.env } : {}),
      },
      parsedBody,
    )
    if (routed !== undefined) return jsonResponse(routed.body, routed.status)
  }

  // Messenger status is disjoint from the dori and push paths, so dispatch
  // order relative to them is flexible; placing it after the dori block and
  // before push/404 keeps the existing routes evaluated first.
  if (path === "/messenger/status" || path.startsWith("/messenger/inbound/")) {
    let parsedBody: unknown
    if (method === "POST") {
      const text = await req.text()
      if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) return errorResponse("body too large", 413)
      if (text.trim() !== "") {
        try {
          parsedBody = JSON.parse(text) as unknown
        } catch {
          return errorResponse("invalid JSON body", 400)
        }
      }
    }
    const messengerRouted = handleMessengerDaemonRoute(path, method, {
      handle: (messenger ?? null) as MessengerLoopsHandle | null,
      ...(parsedBody !== undefined ? { body: parsedBody } : {}),
      webhookSecret: messengerWebhookSecret ?? process.env.OMO_MESSENGER_WEBHOOK_SECRET ?? "",
      providedSecret:
        req.headers.get("x-omo-webhook-secret") ?? req.headers.get("x-webhook-secret") ?? undefined,
    })
    if (messengerRouted !== undefined) return jsonResponse(messengerRouted.body, messengerRouted.status)
  }

  if (path === "/push/notify" || path === "/push/status") {
    let parsedBody: unknown
    if (method === "POST") {
      const text = await req.text()
      if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) return errorResponse("body too large", 413)
      if (text.trim() !== "") {
        try {
          parsedBody = JSON.parse(text) as unknown
        } catch {
          return errorResponse("invalid JSON body", 400)
        }
      }
    }
    const routed = await handlePushNotifyRoute(path, method, {
      delivery: (push ?? null) as PushDeliveryHandle | null,
      agentDir,
      ...(dataDir !== undefined ? { dataDir } : {}),
      body: parsedBody,
    })
    if (routed !== undefined) return jsonResponse(routed.body, routed.status)
  }

  if (path === "/push/subscribe" || path === "/push/subscriptions") {
    let parsedBody: unknown
    if (method === "POST" || method === "DELETE") {
      const text = await req.text()
      if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) return errorResponse("body too large", 413)
      if (text.trim() !== "") {
        try {
          parsedBody = JSON.parse(text) as unknown
        } catch {
          return errorResponse("invalid JSON body", 400)
        }
      }
    }
    const routed = handlePushRoute(
      path,
      method,
      agentDir,
      parsedBody,
      // Threaded only when the daemon owns an effective dataDir: with
      // none, the route derives inside push.ts exactly as before.
      dataDir !== undefined ? { dataDir, env: process.env } : undefined,
    )
    if (routed !== undefined) return jsonResponse(routed.body, routed.status)
  }

  return errorResponse("not found", 404)
}

/**
 * Starts the companion-daemon HTTP JSON API on loopback by default.
 * A non-loopback host requires allowLan:true; port 0 picks an ephemeral port.
 * All responses are JSON; errors are {error: string} with no stack.
 */
export async function startDeviceDaemon(opts: StartDeviceDaemonOptions): Promise<DeviceDaemonHandle> {
  if (typeof opts.agentDir !== "string" || opts.agentDir === "") {
    throw new Error("agentDir required")
  }
  const host = opts.host ?? "127.0.0.1"
  if (!isLoopbackHost(host) && opts.allowLan !== true) {
    throw new Error(`refusing to bind non-loopback host ${host} without allowLan:true`)
  }
  const port = opts.port ?? 0
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("port must be an integer in 0..65535")
  }
  const agentDir = opts.agentDir
  const timers = opts.timers
  const messenger = opts.messenger
  const messengerWebhookSecret =
    typeof opts.messengerWebhookSecret === "string" ? opts.messengerWebhookSecret : undefined
  const push = opts.push
  const dataDir = typeof opts.dataDir === "string" && opts.dataDir !== "" ? opts.dataDir : undefined
  const server = Bun.serve({
    hostname: host,
    port,
    async fetch(req: Request): Promise<Response> {
      try {
        return await handleRequest(req, agentDir, timers, messenger, dataDir, messengerWebhookSecret, push)
      } catch (error) {
        return errorResponse(errorMessage(error), 500)
      }
    },
  })
  const actualPort = server.port ?? port
  let closed = false
  return {
    baseUrl: `http://${displayHost(host)}:${actualPort}`,
    port: actualPort,
    async close(): Promise<void> {
      if (closed) return
      closed = true
      await server.stop(true)
    },
  }
}

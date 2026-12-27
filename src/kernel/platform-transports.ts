// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Live transports for the 20 remaining Hermes platform adapters
// (transport:telegram-poll already lives in local-runners.ts). Every
// wire shape below is ported from that platform's own Hermes plugin
// under plugins/platforms/<id>/ (cited per transport), normalized
// through the feature adapter defs in hermes-platforms.ts, and driven
// only through injected deps (fetcher, command runner, WebSocket,
// TCP dialer, sleep, clock). Tokens come from an explicit dep or the
// plugin's env var NAME (never logged, never echoed in errors);
// missing token/binary/config refuses by exact name. This module is
// the transport boundary: real sleeps live here behind the injected
// sleepMs dep (default real timer), argv arrays only (no shell), and
// no fetch/WebSocket is constructed at import time.

import { createHmac, createPublicKey, randomBytes, sign as cryptoSign, timingSafeEqual, verify as cryptoVerify } from "node:crypto"
import { connect as netConnect, type Socket } from "node:net"
import { connect as tlsConnect, type TLSSocket } from "node:tls"
import type { HermesHttpFetcher, HermesHttpResponse } from "../features/hermes-image-gen.ts"
import type {
  GatewayChatInfo,
  GatewayDeliveryResult,
  GatewayPlatformAdapterDef,
  GatewayTransport,
  GatewayTransportConnectOptions,
  NormalizedInbound,
  NormalizedOutbound,
} from "../features/hermes-gateway-core.ts"
import { getGatewayPlatformAdapter } from "../features/hermes-platforms.ts"
import { createHermesHttpFetcher, createHermesSpeechCommandRunner } from "./local-runners.ts"

// ---------------------------------------------------------------------------
// Common dep shapes
// ---------------------------------------------------------------------------

export interface HermesCommandRunnerDep {
  run(argv: readonly string[], opts: { env: Record<string, string>; input?: string }): Promise<{ exitCode: number; stdout: string; stderr: string }>
}

export interface HermesTcpConnection {
  write(data: string | Uint8Array): void
  chunks(): AsyncIterable<Uint8Array>
  close(): void
  upgradeTls?(host: string): Promise<void>
}

export type HermesTcpDialer = (host: string, port: number, opts: { tls: boolean }) => Promise<HermesTcpConnection>

export interface HermesStreamResponse {
  status: number
  lines: AsyncIterable<string>
  close(): void
}

export type HermesStreamOpener = (url: string, headers: Record<string, string>) => Promise<HermesStreamResponse>

export interface HermesWebSocketLike {
  send(data: string): void
  close(): void
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void
}

export type HermesWebSocketCtor = new (url: string) => HermesWebSocketLike

export interface HermesPlatformTransportDeps {
  /** Explicit secret value; falls back to process.env[envName ?? plugin env name]. */
  token?: string
  envName?: string
  fetcher?: HermesHttpFetcher
  commandRunner?: HermesCommandRunnerDep
  webSocketCtor?: HermesWebSocketCtor
  dialTcp?: HermesTcpDialer
  openStream?: HermesStreamOpener
  sleepMs?: (ms: number) => Promise<void>
  nowMs?: () => number
  baseUrl?: string
  /** Per-platform config bag (plugin `extra`/env names; see each factory). */
  config?: Record<string, unknown>
}

export interface HermesIngestOpts {
  headers?: Record<string, string>
  rawBody?: string | Uint8Array
  query?: Record<string, string>
}

export interface HermesIngestResult {
  accepted: boolean
  dispatched: number
  error?: string
}

export interface HermesIngestTransport extends GatewayTransport {
  ingest(payload: unknown, opts?: HermesIngestOpts): Promise<HermesIngestResult>
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function rec(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function strOf(value: unknown): string {
  return typeof value === "string" ? value : value === undefined || value === null ? "" : String(value)
}

function numOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function redactSecret(text: string, secret: string): string {
  return secret !== "" ? text.split(secret).join("***") : text
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8")
  const bb = Buffer.from(b, "utf8")
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

function headerOf(headers: Record<string, string> | undefined, name: string): string {
  if (headers === undefined) return ""
  const wanted = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value
  }
  return ""
}

function deliveryFailure(label: string, status: number, retryAfterSeconds?: number): GatewayDeliveryResult {
  if (status === 401 || status === 403) return { ok: false, errorKind: "forbidden", error: `${label} forbidden (HTTP ${status})` }
  if (status === 404) return { ok: false, errorKind: "chat_not_found", error: `${label} chat not found (HTTP 404)` }
  if (status === 429) return { ok: false, errorKind: "rate_limited", error: `${label} rate limited (HTTP 429)`, retryAfterSeconds: retryAfterSeconds ?? 5 }
  if (status >= 500) return { ok: false, errorKind: "transient", error: `${label} server error (HTTP ${status})`, retryAfterSeconds: 5 }
  if (status === 400) return { ok: false, errorKind: "unknown", error: `${label} bad request (HTTP 400)` }
  return { ok: false, errorKind: "transient", error: `${label} failed (HTTP ${status})`, retryAfterSeconds: 5 }
}

function parseRetryAfterSeconds(json: Record<string, unknown>, headers: Record<string, string> | undefined): number | undefined {
  const fromJson = numOf(rec(json["parameters"])["retry_after"]) ?? numOf(json["retry_after"]) ?? numOf(json["retryAfterSeconds"])
  if (fromJson !== undefined) return fromJson
  const header = headers !== undefined ? headerOf(headers, "retry-after") : ""
  const parsed = Number(header)
  return header !== "" && Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

const defaultSleep = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms))

function formBody(fields: Record<string, string>): string {
  return Object.entries(fields)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&")
}

function base64UrlEncode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

// ---------------------------------------------------------------------------
// Default HTTP streaming opener (ntfy / signal SSE / photon inbound)
// ---------------------------------------------------------------------------

async function* emptyLines(): AsyncGenerator<string> {
  return
}

async function defaultOpenStream(url: string, headers: Record<string, string>): Promise<HermesStreamResponse> {
  const res = await fetch(url, { headers })
  const body = res.body as {
    getReader?: () => {
      read(): Promise<{ done: boolean; value?: Uint8Array }>
      cancel(): Promise<void>
    }
  } | null
  if (body === null || typeof body.getReader !== "function") {
    return { status: res.status, lines: emptyLines(), close: () => undefined }
  }
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let closed = false
  const lines = (async function* (): AsyncGenerator<string> {
    let buffer = ""
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let idx = buffer.indexOf("\n")
        while (idx >= 0) {
          yield buffer.slice(0, idx).replace(/\r$/, "")
          buffer = buffer.slice(idx + 1)
          idx = buffer.indexOf("\n")
        }
      }
      buffer += decoder.decode()
      if (buffer !== "") yield buffer.replace(/\r$/, "")
    } finally {
      if (!closed) {
        closed = true
        await reader.cancel().catch(() => undefined)
      }
    }
  })()
  return {
    status: res.status,
    lines,
    close: () => {
      closed = true
      void reader.cancel().catch(() => undefined)
    },
  }
}

// ---------------------------------------------------------------------------
// Default TCP dialer (node:net / node:tls, STARTTLS-capable)
// ---------------------------------------------------------------------------

class DefaultTcpConnection implements HermesTcpConnection {
  private socket: Socket | TLSSocket
  private readonly queue: Uint8Array[] = []
  private waiters: Array<(chunk: Uint8Array | null) => void> = []
  private ended = false

  constructor(socket: Socket | TLSSocket) {
    this.socket = socket
    this.attach(socket)
  }

  private attach(socket: Socket | TLSSocket): void {
    socket.on("data", (chunk: Buffer) => {
      const bytes = new Uint8Array(chunk)
      const waiter = this.waiters.shift()
      if (waiter !== undefined) waiter(bytes)
      else this.queue.push(bytes)
    })
    const end = (): void => {
      this.ended = true
      for (const waiter of this.waiters.splice(0)) waiter(null)
    }
    socket.on("end", end)
    socket.on("close", end)
    socket.on("error", end)
  }

  write(data: string | Uint8Array): void {
    this.socket.write(data as Buffer)
  }

  chunks(): AsyncIterable<Uint8Array> {
    const self = this
    return {
      [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
        return {
          next(): Promise<IteratorResult<Uint8Array>> {
            const queued = self.queue.shift()
            if (queued !== undefined) return Promise.resolve({ done: false, value: queued })
            if (self.ended) return Promise.resolve({ done: true, value: undefined })
            return new Promise<IteratorResult<Uint8Array>>((resolve) => {
              self.waiters.push((chunk) => {
                resolve(chunk === null ? { done: true, value: undefined } : { done: false, value: chunk })
              })
            })
          },
        }
      },
    }
  }

  close(): void {
    this.socket.destroy()
  }

  async upgradeTls(host: string): Promise<void> {
    const plain = this.socket
    plain.removeAllListeners("data")
    plain.removeAllListeners("end")
    plain.removeAllListeners("close")
    plain.removeAllListeners("error")
    const upgraded = tlsConnect({ socket: plain, servername: host })
    await new Promise<void>((resolve, reject) => {
      upgraded.once("secureConnect", resolve)
      upgraded.once("error", reject)
    })
    this.socket = upgraded
    this.attach(upgraded)
  }
}

function defaultDialTcp(host: string, port: number, opts: { tls: boolean }): Promise<HermesTcpConnection> {
  return new Promise<HermesTcpConnection>((resolve, reject) => {
    const socket = opts.tls ? tlsConnect({ host, port, servername: host }) : netConnect({ host, port })
    const onConnect = (): void => {
      socket.off("error", onError)
      resolve(new DefaultTcpConnection(socket))
    }
    const onError = (err: Error): void => reject(err)
    socket.once("error", onError)
    if (opts.tls) socket.once("secureConnect", onConnect)
    else socket.once("connect", onConnect)
  })
}

function defaultWebSocketCtor(): HermesWebSocketCtor {
  const ctor = (globalThis as { WebSocket?: unknown }).WebSocket
  if (typeof ctor !== "function") {
    throw new Error("WebSocket global is unavailable in this runtime")
  }
  return ctor as HermesWebSocketCtor
}

/** Buffered line reader over a chunk stream (SMTP/IRC/IMAP share it). */
class LineReader {
  private buffer = ""
  private readonly decoder = new TextDecoder()
  private exhausted = false

  constructor(private readonly iter: AsyncIterator<Uint8Array>) {}

  private async fill(): Promise<boolean> {
    if (this.exhausted) return false
    const { done, value } = await this.iter.next()
    if (done) {
      this.exhausted = true
      this.buffer += this.decoder.decode()
      return false
    }
    this.buffer += this.decoder.decode(value, { stream: true })
    return true
  }

  async nextLine(): Promise<string | null> {
    for (;;) {
      const idx = this.buffer.indexOf("\n")
      if (idx >= 0) {
        const line = this.buffer.slice(0, idx).replace(/\r$/, "")
        this.buffer = this.buffer.slice(idx + 1)
        return line
      }
      if (this.exhausted) {
        if (this.buffer === "") return null
        const line = this.buffer.replace(/\r$/, "")
        this.buffer = ""
        return line
      }
      const more = await this.fill()
      if (!more && this.buffer === "") return null
    }
  }

  /** Reads exactly `n` characters (IMAP FETCH literals are text mail). */
  async readExact(n: number): Promise<string> {
    while (this.buffer.length < n && !this.exhausted) {
      await this.fill()
    }
    const out = this.buffer.slice(0, n)
    this.buffer = this.buffer.slice(n)
    return out
  }

  discardBuffered(): void {
    this.buffer = ""
  }
}

function lineReaderFor(conn: HermesTcpConnection): LineReader {
  return new LineReader(conn.chunks()[Symbol.asyncIterator]())
}

// ---------------------------------------------------------------------------
// Per-transport context
// ---------------------------------------------------------------------------

interface TransportCtx {
  adapter: GatewayPlatformAdapterDef | undefined
  fetcher: HermesHttpFetcher
  sleep: (ms: number) => Promise<void>
  now: () => number
  secret(): string
  cfgStr(key: string, envName?: string, fallback?: string): string
  cfgNum(key: string, envName?: string, fallback?: number): number | undefined
  cfgBool(key: string, envName?: string, fallback?: boolean): boolean
}

function makeCtx(platformId: string, deps: HermesPlatformTransportDeps): TransportCtx {
  const sleep = deps.sleepMs ?? defaultSleep
  const now = deps.nowMs ?? Date.now
  const cfg = deps.config ?? {}
  return {
    adapter: getGatewayPlatformAdapter(platformId),
    fetcher: deps.fetcher ?? createHermesHttpFetcher(),
    sleep,
    now,
    secret(): string {
      if (deps.token !== undefined && deps.token !== "") return deps.token
      const envName = deps.envName ?? ""
      return envName !== "" ? (process.env[envName] ?? "") : ""
    },
    cfgStr(key, envName, fallback) {
      const fromCfg = cfg[key]
      if (typeof fromCfg === "string" && fromCfg !== "") return fromCfg
      if (typeof fromCfg === "number" && Number.isFinite(fromCfg)) return String(fromCfg)
      if (envName !== undefined) {
        const fromEnv = process.env[envName]
        if (fromEnv !== undefined && fromEnv !== "") return fromEnv
      }
      return fallback ?? ""
    },
    cfgNum(key, envName, fallback) {
      const fromCfg = cfg[key]
      if (typeof fromCfg === "number" && Number.isFinite(fromCfg)) return fromCfg
      const raw = typeof fromCfg === "string" && fromCfg !== "" ? fromCfg : envName !== undefined ? (process.env[envName] ?? "") : ""
      const parsed = Number(raw)
      return raw !== "" && Number.isFinite(parsed) ? parsed : fallback
    },
    cfgBool(key, envName, fallback) {
      const fromCfg = cfg[key]
      if (typeof fromCfg === "boolean") return fromCfg
      const raw = typeof fromCfg === "string" && fromCfg !== "" ? fromCfg : envName !== undefined ? (process.env[envName] ?? "") : ""
      if (raw !== "") return ["true", "1", "yes"].includes(raw.trim().toLowerCase())
      return fallback ?? false
    },
  }
}

function normalizeWith(ctx: TransportCtx, payload: unknown): NormalizedInbound | null {
  return ctx.adapter !== undefined ? ctx.adapter.normalize(payload) : null
}

async function dispatchPayload(ctx: TransportCtx, opts: GatewayTransportConnectOptions | null, payload: unknown): Promise<boolean> {
  if (opts === null) return false
  const normalized = normalizeWith(ctx, payload)
  if (normalized === null) return false
  await opts.dispatch(normalized)
  return true
}

function refusedIngest(error: string): HermesIngestResult {
  return { accepted: false, dispatched: 0, error }
}

function acceptedIngest(dispatched: number): HermesIngestResult {
  return { accepted: true, dispatched }
}

// ---------------------------------------------------------------------------
// a2a-http (Hermes plugins/platforms/a2a/adapter.py + tools.py/protocol.py)
// Inbound: Hermes serves JSON-RPC tasks; the daemon route forwards
// payloads to ingest(). Outbound: JSON-RPC SendMessage (v1.0 method
// "message/send", tools.py rpc_params) to the peer agent card URL;
// Agent Card discovery at /.well-known/agent-card.json with the
// legacy agent.json fallback (tools.py:70-78). Bearer auth via
// A2A_BEARER_TOKEN (security.py authenticate).
// ---------------------------------------------------------------------------

export function createA2aTransport(deps: HermesPlatformTransportDeps = {}): HermesIngestTransport {
  const ctx = makeCtx("a2a", { ...deps, envName: deps.envName ?? "A2A_BEARER_TOKEN" })
  const peerUrlOf = (chatId?: string): string => {
    const configured = ctx.cfgStr("peerUrl", "A2A_PEER_URL") || ctx.cfgStr("url", "A2A_URL") || deps.baseUrl || ""
    if (configured !== "") return configured.replace(/\/$/, "")
    if (chatId !== undefined && /^https?:\/\//.test(chatId)) return chatId.replace(/\/$/, "")
    return ""
  }
  let opts: GatewayTransportConnectOptions | null = null
  const fetchCard = async (base: string, token: string): Promise<Record<string, unknown> | null> => {
    const headers: Record<string, string> = token !== "" ? { Authorization: `Bearer ${token}` } : {}
    for (const path of ["/.well-known/agent-card.json", "/.well-known/agent.json"]) {
      const res: HermesHttpResponse = await ctx.fetcher({ url: `${base}${path}`, method: "GET", headers }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
      if (res.status >= 200 && res.status < 300 && isRecord(res.json)) return res.json
    }
    return null
  }
  return {
    transportName: "transport:a2a-http",
    async connect(options) {
      opts = options
      const peer = peerUrlOf()
      if (peer === "") return true
      const card = await fetchCard(peer, ctx.secret())
      if (card === null) {
        options.reportFailure({ error: "a2a transport refused: peer Agent Card unreachable at configured peer URL (A2A_PEER_URL)" })
        return false
      }
      return true
    },
    async disconnect() {
      opts = null
    },
    async send(outbound) {
      const peer = peerUrlOf(outbound.chatId)
      if (peer === "") {
        return { ok: false, errorKind: "unknown", error: "a2a send refused: no peer URL configured (A2A_PEER_URL)" }
      }
      const token = ctx.secret()
      const body: Record<string, unknown> = {
        jsonrpc: "2.0",
        id: `hermes-${ctx.now()}`,
        method: "message/send",
        params: {
          message: {
            role: "user",
            messageId: `msg-${ctx.now()}`,
            ...(outbound.threadId !== undefined && outbound.threadId !== "" ? { contextId: outbound.threadId } : {}),
            parts: [{ kind: "text", text: outbound.text }],
          },
        },
      }
      const res: HermesHttpResponse = await ctx.fetcher({
        url: peer,
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token !== "" ? { Authorization: `Bearer ${token}` } : {}) },
        body,
      }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
      if (res.status < 200 || res.status >= 300) return deliveryFailure("a2a send", res.status)
      const root = rec(res.json)
      const result = rec(root["result"])
      const message = rec(result["message"])
      const messageId = strOf(message["messageId"]) || strOf(result["id"]) || strOf(result["taskId"]) || undefined
      return { ok: true, ...(messageId !== undefined && messageId !== "" ? { messageId } : {}) }
    },
    async getChatInfo(chatId) {
      const peer = peerUrlOf(chatId)
      if (peer === "") return { name: chatId, type: "dm", chatId }
      const card = await fetchCard(peer, ctx.secret())
      return { name: card !== null ? strOf(card["name"]) || chatId : chatId, type: "dm", chatId }
    },
    async ingest(payload, ingestOpts) {
      if (opts === null) return refusedIngest("a2a ingest refused: transport not connected")
      const token = ctx.secret()
      if (token !== "") {
        const auth = headerOf(ingestOpts?.headers, "authorization")
        if (auth !== `Bearer ${token}`) return refusedIngest("a2a ingest refused: bearer token mismatch (A2A_BEARER_TOKEN)")
      }
      const ok = await dispatchPayload(ctx, opts, payload)
      return acceptedIngest(ok ? 1 : 0)
    },
  }
}

// ---------------------------------------------------------------------------
// bluebubbles-rest (Hermes plugins/platforms/bluebubbles/adapter.py)
// REST base BLUEBUBBLES_SERVER_URL; every request carries
// ?password=< BLUEBUBBLES_PASSWORD> (_api_url, adapter.py:188-189);
// connect probes /api/v1/ping + /api/v1/server/info (adapter.py:256);
// inbound is a registered webhook whose callback credential is
// HMAC-SHA256(password, "bluebubbles-webhook") hex
// (_webhook_token_for, adapter.py:98-101), verified constant-time
// against the ?password= query or x-password header
// (_webhook_token, adapter.py:634; _handle_webhook :658). Send posts
// /api/v1/message/text {chatGuid,tempGuid,message} after resolving
// the GUID via /api/v1/chat/query (adapter.py:423,462-465).
// ---------------------------------------------------------------------------

export function createBlueBubblesTransport(deps: HermesPlatformTransportDeps = {}): HermesIngestTransport {
  const ctx = makeCtx("bluebubbles", { ...deps, envName: deps.envName ?? "BLUEBUBBLES_PASSWORD" })
  const serverUrl = (): string => {
    const raw = (deps.baseUrl ?? "") !== "" ? (deps.baseUrl as string) : ctx.cfgStr("serverUrl", "BLUEBUBBLES_SERVER_URL")
    const withScheme = raw !== "" && !/^https?:\/\//i.test(raw) ? `http://${raw}` : raw
    return withScheme.replace(/\/$/, "")
  }
  const apiUrl = (path: string): string => {
    const sep = path.includes("?") ? "&" : "?"
    return `${serverUrl()}${path}${sep}password=${encodeURIComponent(ctx.secret())}`
  }
  const tempGuid = (): string => `temp-${ctx.now()}`
  let opts: GatewayTransportConnectOptions | null = null
  const guidCache = new Map<string, string>()
  const api = async (method: string, path: string, body?: Record<string, unknown>): Promise<HermesHttpResponse> => {
    return ctx.fetcher({
      url: apiUrl(path),
      method,
      headers: { "Content-Type": "application/json" },
      ...(body !== undefined ? { body } : {}),
    }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
  }
  const resolveGuid = async (target: string): Promise<string | null> => {
    const trimmed = target.trim()
    if (trimmed === "") return null
    if (trimmed.includes(";")) return trimmed
    const cached = guidCache.get(trimmed)
    if (cached !== undefined) return cached
    const res = await api("POST", "/api/v1/chat/query", { limit: 100, offset: 0 })
    if (res.status < 200 || res.status >= 300) return null
    const data = listOf(rec(res.json)["data"])
    for (const raw of data) {
      const chat = rec(raw)
      if ((strOf(chat["chatIdentifier"]) || strOf(chat["identifier"])) !== trimmed) continue
      const guid = strOf(chat["guid"]) || strOf(chat["chatGuid"])
      if (guid !== "") {
        guidCache.set(trimmed, guid)
        return guid
      }
      return null
    }
    return null
  }
  return {
    transportName: "transport:bluebubbles-rest",
    async connect(options) {
      opts = options
      if (serverUrl() === "" || ctx.secret() === "") {
        options.reportFailure({ error: "bluebubbles transport refused: BLUEBUBBLES_SERVER_URL and BLUEBUBBLES_PASSWORD are required" })
        return false
      }
      const ping = await api("GET", "/api/v1/ping")
      const info = ping.status >= 200 && ping.status < 300 ? await api("GET", "/api/v1/server/info") : ping
      if (info.status < 200 || info.status >= 300) {
        options.reportFailure({ error: `bluebubbles transport refused: server unreachable (HTTP ${info.status})` })
        return false
      }
      const webhookUrl = ctx.cfgStr("webhookUrl", "BLUEBUBBLES_WEBHOOK_URL")
      if (webhookUrl !== "") {
        const token = createHmac("sha256", ctx.secret()).update("bluebubbles-webhook").digest("hex")
        const sep = webhookUrl.includes("?") ? "&" : "?"
        await api("POST", "/api/v1/webhook", { url: `${webhookUrl}${sep}password=${token}`, events: ["new-message", "updated-message"] }).catch(() => undefined)
      }
      return true
    },
    async disconnect() {
      opts = null
    },
    async send(outbound) {
      if (serverUrl() === "" || ctx.secret() === "") {
        return { ok: false, errorKind: "unknown", error: "bluebubbles send refused: BLUEBUBBLES_SERVER_URL/BLUEBUBBLES_PASSWORD not configured" }
      }
      if (outbound.text.trim() === "") return { ok: false, errorKind: "unknown", error: "bluebubbles send requires text" }
      const guid = await resolveGuid(outbound.chatId)
      if (guid === null) {
        const created = await api("POST", "/api/v1/chat/new", { addresses: [outbound.chatId], message: outbound.text, tempGuid: tempGuid() })
        if (created.status < 200 || created.status >= 300) {
          return { ok: false, errorKind: "chat_not_found", error: "bluebubbles chat not found for target" }
        }
        const data = rec(rec(created.json)["data"])
        return { ok: true, ...(strOf(data["guid"]) !== "" ? { messageId: strOf(data["guid"]) } : {}) }
      }
      const res = await api("POST", "/api/v1/message/text", { chatGuid: guid, tempGuid: tempGuid(), message: outbound.text })
      if (res.status < 200 || res.status >= 300) return deliveryFailure("bluebubbles send", res.status)
      const data = rec(rec(res.json)["data"])
      const messageId = strOf(data["guid"]) || strOf(data["messageGuid"])
      return { ok: true, ...(messageId !== "" ? { messageId } : {}) }
    },
    async getChatInfo(chatId) {
      const isGroup = chatId.includes(";+;")
      let name = chatId
      const guid = await resolveGuid(chatId).catch(() => null)
      if (guid !== null && serverUrl() !== "") {
        const res = await api("GET", `/api/v1/chat/${encodeURIComponent(guid)}?with=participants`)
        if (res.status >= 200 && res.status < 300) {
          const data = rec(rec(res.json)["data"])
          name = strOf(data["displayName"]) || strOf(data["chatIdentifier"]) || chatId
        }
      }
      return { name, type: isGroup ? "group" : "dm", chatId }
    },
    async ingest(payload, ingestOpts) {
      if (opts === null) return refusedIngest("bluebubbles ingest refused: transport not connected")
      const password = ctx.secret()
      if (password === "") return refusedIngest("bluebubbles ingest refused: BLUEBUBBLES_PASSWORD is not set")
      const expected = createHmac("sha256", password).update("bluebubbles-webhook").digest("hex")
      const presented = ingestOpts?.query?.["password"] ?? headerOf(ingestOpts?.headers, "x-password")
      if (presented === undefined || presented === "" || !timingSafeStringEqual(presented, expected)) {
        return refusedIngest("bluebubbles ingest refused: webhook credential mismatch")
      }
      let parsed: unknown = payload
      if (typeof payload === "string") {
        try {
          parsed = JSON.parse(payload) as unknown
        } catch {
          return refusedIngest("bluebubbles ingest refused: invalid JSON payload")
        }
      }
      const root = rec(parsed)
      const data = root["data"]
      const record = isRecord(data) ? data : Array.isArray(data) ? rec(data[0]) : isRecord(root["message"]) ? root["message"] : root
      const eventType = strOf(root["type"]) || strOf(root["event"])
      if (eventType !== "" && !["new-message", "message", "updated-message"].includes(eventType)) {
        return acceptedIngest(0)
      }
      if (record["isFromMe"] === true || record["fromMe"] === true || record["is_from_me"] === true) {
        return acceptedIngest(0)
      }
      const ok = await dispatchPayload(ctx, opts, record)
      return acceptedIngest(ok ? 1 : 0)
    },
  }
}

// ---------------------------------------------------------------------------
// buzz-cli (Hermes plugins/platforms/buzz/adapter.py)
// All relay operations shell out to the buzz CLI binary (argv only,
// private key via subprocess env, adapter.py:397-408 _exec_buzz).
// Connect: `buzz users get` for identity (adapter.py:634), then
// `buzz channels list` (:655). Poll fallback:
// `buzz messages get --channel <id> --limit <n>` (:1256). Send:
// `buzz messages send --channel <id> --content -` with the text on
// stdin and receipt {accepted:true,event_id} validated
// (adapter.py:827, _parse_send_receipt :444). Missing binary refuses
// by exact name `buzz` (adapter.py:622 cli_missing).
// ---------------------------------------------------------------------------

export function createBuzzTransport(deps: HermesPlatformTransportDeps = {}): HermesIngestTransport {
  const ctx = makeCtx("buzz", { ...deps, envName: deps.envName ?? "BUZZ_PRIVATE_KEY" })
  const runner: HermesCommandRunnerDep = deps.commandRunner ?? createHermesSpeechCommandRunner()
  const cliPath = (): string => ctx.cfgStr("cliPath", "BUZZ_CLI_PATH", "buzz")
  const relayUrl = (): string => ctx.cfgStr("relayUrl", "BUZZ_RELAY_URL")
  const pollIntervalMs = ctx.cfgNum("pollIntervalMs", undefined, 3000) ?? 3000
  const pollLimit = ctx.cfgNum("pollLimit", undefined, 50) ?? 50
  let opts: GatewayTransportConnectOptions | null = null
  let stopped = true
  let selfPubkey = ""
  const channelNames = new Map<string, string>()
  const seen = new Set<string>()
  const runCli = async (args: string[], input?: string): Promise<{ missing: boolean; exitCode: number; stdout: string; stderr: string }> => {
    const env: Record<string, string> = { PATH: process.env["PATH"] ?? "" }
    const relay = relayUrl()
    if (relay !== "") env["BUZZ_RELAY_URL"] = relay
    const key = ctx.secret()
    if (key !== "") env["BUZZ_PRIVATE_KEY"] = key
    try {
      const res = await runner.run([cliPath(), ...args], { env, ...(input !== undefined ? { input } : {}) })
      return { missing: false, exitCode: res.exitCode, stdout: res.stdout, stderr: redactSecret(res.stderr, key) }
    } catch {
      return { missing: true, exitCode: -1, stdout: "", stderr: "" }
    }
  }
  const parseJsonList = (stdout: string): Array<Record<string, unknown>> => {
    try {
      const parsed: unknown = JSON.parse(stdout === "" ? "[]" : stdout)
      return Array.isArray(parsed) ? parsed.filter(isRecord) : []
    } catch {
      return []
    }
  }
  const watchedChannels = (): string[] => {
    const configured = ctx.cfgStr("channels", "BUZZ_CHANNELS")
    if (configured !== "") return configured.split(",").map((c) => c.trim()).filter((c) => c !== "")
    return [...channelNames.keys()]
  }
  const dispatchEvent = async (raw: unknown): Promise<boolean> => {
    const event = rec(raw)
    const id = strOf(event["id"]) || strOf(event["event_id"])
    const pubkey = (strOf(event["pubkey"]) || strOf(event["npub"]) || strOf(event["author"])).toLowerCase()
    if (id === "" || seen.has(id)) return false
    if (selfPubkey !== "" && pubkey === selfPubkey) return false
    seen.add(id)
    return dispatchPayload(ctx, opts, event)
  }
  const pollOnce = async (options: GatewayTransportConnectOptions): Promise<void> => {
    for (const channelId of watchedChannels()) {
      const res = await runCli(["messages", "get", "--channel", channelId, "--limit", String(pollLimit)])
      if (res.missing || res.exitCode !== 0) continue
      for (const event of parseJsonList(res.stdout)) {
        await dispatchEvent(event)
      }
      void options
    }
  }
  return {
    transportName: "transport:buzz-cli",
    async connect(options) {
      opts = options
      if (relayUrl() === "") {
        options.reportFailure({ error: "buzz transport refused: config_missing BUZZ_RELAY_URL must be set" })
        return false
      }
      if (ctx.secret() === "") {
        options.reportFailure({ error: "buzz transport refused: config_missing BUZZ_PRIVATE_KEY must be set" })
        return false
      }
      const me = await runCli(["users", "get"])
      if (me.missing) {
        options.reportFailure({ error: "buzz transport refused: cli_missing buzz CLI binary not found (set BUZZ_CLI_PATH or put 'buzz' on PATH)" })
        return false
      }
      if (me.exitCode !== 0) {
        options.reportFailure({ error: "buzz transport refused: buzz users get failed; is the key a member of this community?" })
        return false
      }
      const profiles = parseJsonList(me.stdout)
      const first = profiles[0]
      if (first === undefined || strOf(first["pubkey"]) === "") {
        options.reportFailure({ error: "buzz transport refused: buzz users get returned no profile" })
        return false
      }
      selfPubkey = strOf(first["pubkey"]).toLowerCase()
      const channels = await runCli(["channels", "list"])
      if (channels.exitCode !== 0) {
        options.reportFailure({ error: "buzz transport refused: buzz channels list failed" })
        return false
      }
      for (const channel of parseJsonList(channels.stdout)) {
        const id = strOf(channel["channel_id"]) || strOf(channel["id"])
        if (id !== "") channelNames.set(id, strOf(channel["name"]) || id)
      }
      if (watchedChannels().length === 0) {
        options.reportFailure({ error: "buzz transport refused: config_missing no Buzz channels to watch (configure BUZZ_CHANNELS or join a channel)" })
        return false
      }
      stopped = false
      const loop = async (): Promise<void> => {
        while (!stopped) {
          try {
            await pollOnce(options)
          } catch {
            if (!stopped) options.reportFailure({ error: "buzz poll transport error (network)", retryAfterSeconds: 5 })
          }
          if (!stopped) await ctx.sleep(pollIntervalMs)
        }
      }
      void loop()
      return true
    },
    async disconnect() {
      stopped = true
      opts = null
    },
    async send(outbound) {
      if (outbound.text === "") return { ok: false, errorKind: "unknown", error: "buzz send refused: empty message" }
      const args = ["messages", "send", "--channel", outbound.chatId, "--content", "-"]
      const anchor = outbound.threadId ?? outbound.replyToMessageId
      if (anchor !== undefined && anchor !== "") args.push("--reply-to", anchor)
      const res = await runCli(args, outbound.text)
      if (res.missing) {
        return { ok: false, errorKind: "transient", error: "buzz send refused: cli_missing buzz CLI binary not found (set BUZZ_CLI_PATH or put 'buzz' on PATH)", retryAfterSeconds: 5 }
      }
      if (res.exitCode !== 0) {
        return { ok: false, errorKind: "transient", error: `buzz send failed (exit ${res.exitCode})`, retryAfterSeconds: res.exitCode === 2 ? 5 : undefined }
      }
      let receipt: Record<string, unknown> = {}
      try {
        const parsed: unknown = JSON.parse(res.stdout === "" ? "{}" : res.stdout)
        receipt = rec(parsed)
      } catch {
        receipt = {}
      }
      if (receipt["accepted"] !== true || strOf(receipt["event_id"]) === "") {
        const detail = strOf(receipt["message"]) || "invalid CLI response"
        return { ok: false, errorKind: "unknown", error: `buzz send refused: ${detail}` }
      }
      seen.add(strOf(receipt["event_id"]))
      return { ok: true, messageId: strOf(receipt["event_id"]) }
    },
    async getChatInfo(chatId) {
      return { name: channelNames.get(chatId) ?? chatId, type: "group", chatId }
    },
    async ingest(payload) {
      if (opts === null) return refusedIngest("buzz ingest refused: transport not connected")
      const ok = await dispatchEvent(payload)
      return acceptedIngest(ok ? 1 : 0)
    },
  }
}

// ---------------------------------------------------------------------------
// discord-gateway (Hermes plugins/platforms/discord/adapter.py)
// Hermes uses discord.py (adapter.py:7, Intents at :936-943:
// message_content + dm_messages + guild_messages + voice_states on
// Intents.default()). The wire protocol below is the Discord Gateway
// protocol discord.py implements: GET /gateway/bot for the URL,
// op 10 Hello{heartbeat_interval}, op 2 Identify{token:"Bot <t>",
// intents, properties}, op 0 READY{session_id,resume_gateway_url},
// op 1/11 heartbeats, op 6 resume, MESSAGE_CREATE dispatches.
// Outbound is REST POST /channels/{id}/messages with
// Authorization: Bot <token> (adapter.py:6343,6386) on
// https://discord.com/api/v10 (discord.py default API base).
// ---------------------------------------------------------------------------

const DISCORD_DEFAULT_INTENTS =
  (1 << 0) | // GUILDS
  (1 << 2) | // GUILD_BANS
  (1 << 3) | // GUILD_EMOJIS_AND_STICKERS
  (1 << 4) | // GUILD_INTEGRATIONS
  (1 << 5) | // GUILD_WEBHOOKS
  (1 << 6) | // GUILD_INVITES
  (1 << 7) | // GUILD_VOICE_STATES (adapter.py:943)
  (1 << 9) | // GUILD_MESSAGES (adapter.py:939)
  (1 << 10) | // GUILD_MESSAGE_REACTIONS
  (1 << 11) | // GUILD_MESSAGE_TYPING
  (1 << 12) | // DIRECT_MESSAGES (adapter.py:938)
  (1 << 13) | // DIRECT_MESSAGE_REACTIONS
  (1 << 14) | // DIRECT_MESSAGE_TYPING
  (1 << 15) // MESSAGE_CONTENT privileged, enabled at adapter.py:937

export function createDiscordTransport(deps: HermesPlatformTransportDeps = {}): HermesIngestTransport {
  const ctx = makeCtx("discord", { ...deps, envName: deps.envName ?? "DISCORD_BOT_TOKEN" })
  const apiBase = (): string => (deps.baseUrl ?? "").replace(/\/$/, "") || ctx.cfgStr("apiBase", undefined, "https://discord.com/api/v10").replace(/\/$/, "")
  const intents = ctx.cfgNum("intents", undefined, DISCORD_DEFAULT_INTENTS) ?? DISCORD_DEFAULT_INTENTS
  let opts: GatewayTransportConnectOptions | null = null
  let socket: HermesWebSocketLike | null = null
  let stopped = true
  let sessionId = ""
  let resumeUrl = ""
  let lastSeq: number | null = null
  let selfUserId = ""
  let readyResolve: ((ok: boolean) => void) | null = null

  const sendFrame = (op: number, d: unknown): void => {
    if (socket !== null) socket.send(JSON.stringify({ op, d }))
  }
  const identify = (): void => {
    sendFrame(2, {
      token: `Bot ${ctx.secret()}`,
      intents,
      properties: { os: "linux", browser: "omo-opencode-port", device: "omo-opencode-port" },
    })
  }
  const resume = (): void => {
    sendFrame(6, { token: `Bot ${ctx.secret()}`, session_id: sessionId, seq: lastSeq ?? 0 })
  }
  const heartbeatLoop = async (intervalMs: number): Promise<void> => {
    while (!stopped) {
      await ctx.sleep(Math.max(1000, intervalMs))
      if (stopped) return
      sendFrame(1, lastSeq)
    }
  }
  const handleFrame = async (raw: string): Promise<void> => {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      return
    }
    const frame = rec(parsed)
    const op = numOf(frame["op"])
    const data = frame["d"]
    if (op === 10) {
      const interval = numOf(rec(data)["heartbeat_interval"]) ?? 45000
      if (sessionId !== "" && resumeUrl !== "") resume()
      else identify()
      void heartbeatLoop(interval)
      return
    }
    if (op === 0) {
      const seq = numOf(frame["s"])
      if (seq !== undefined) lastSeq = seq
      const t = strOf(frame["t"])
      const d = rec(data)
      if (t === "READY") {
        sessionId = strOf(d["session_id"])
        resumeUrl = strOf(d["resume_gateway_url"])
        selfUserId = strOf(rec(d["user"])["id"])
        if (readyResolve !== null) {
          const resolve = readyResolve
          readyResolve = null
          resolve(true)
        }
        return
      }
      if (t === "MESSAGE_CREATE") {
        const author = rec(d["author"])
        if (selfUserId !== "" && strOf(author["id"]) === selfUserId) return
        if (opts !== null) await dispatchPayload(ctx, opts, d)
        return
      }
      if (t === "RESUMED") return
      return
    }
    if (op === 1) {
      sendFrame(1, lastSeq)
      return
    }
    if (op === 7) {
      if (sessionId !== "") resume()
      else identify()
      return
    }
    if (op === 9) {
      sessionId = ""
      resumeUrl = ""
      identify()
    }
  }

  return {
    transportName: "transport:discord-gateway",
    async connect(options) {
      opts = options
      if (ctx.secret() === "") {
        options.reportFailure({ error: "discord transport refused: DISCORD_BOT_TOKEN is not set (env ref by name only)" })
        return false
      }
      let gatewayUrl = ctx.cfgStr("gatewayUrl", "DISCORD_GATEWAY_URL")
      if (gatewayUrl === "") {
        const res: HermesHttpResponse = await ctx.fetcher({
          url: `${apiBase()}/gateway/bot`,
          method: "GET",
          headers: { Authorization: `Bot ${ctx.secret()}` },
        }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
        const found = strOf(rec(res.json)["url"])
        if (res.status < 200 || res.status >= 300 || found === "") {
          options.reportFailure({ error: `discord transport refused: gateway discovery failed (HTTP ${res.status})` })
          return false
        }
        gatewayUrl = found
      }
      stopped = false
      const Ctor = deps.webSocketCtor ?? defaultWebSocketCtor()
      const url = gatewayUrl.includes("?") ? `${gatewayUrl}&v=10&encoding=json` : `${gatewayUrl}?v=10&encoding=json`
      let ws: HermesWebSocketLike
      try {
        ws = new Ctor(url)
      } catch {
        options.reportFailure({ error: "discord transport refused: WebSocket constructor unavailable" })
        return false
      }
      socket = ws
      const readyPromise = new Promise<boolean>((resolve) => {
        readyResolve = resolve
      })
      ws.addEventListener("message", (event: { data?: unknown }) => {
        if (typeof event.data === "string") void handleFrame(event.data)
      })
      ws.addEventListener("close", () => {
        if (readyResolve !== null) {
          const resolve = readyResolve
          readyResolve = null
          resolve(false)
        }
        if (!stopped) opts?.reportFailure({ error: "discord gateway socket closed", retryAfterSeconds: 5 })
      })
      ws.addEventListener("error", () => {
        if (readyResolve !== null) {
          const resolve = readyResolve
          readyResolve = null
          resolve(false)
        }
      })
      const ready = await readyPromise
      if (!ready) {
        options.reportFailure({ error: "discord transport refused: gateway never became READY (check DISCORD_BOT_TOKEN and privileged intents)" })
        stopped = true
        socket = null
        return false
      }
      return true
    },
    async disconnect() {
      stopped = true
      socket?.close()
      socket = null
      opts = null
    },
    async send(outbound) {
      if (ctx.secret() === "") return { ok: false, errorKind: "unknown", error: "discord send refused: DISCORD_BOT_TOKEN is not set" }
      const target = outbound.threadId !== undefined && outbound.threadId !== "" ? outbound.threadId : outbound.chatId
      const body: Record<string, unknown> = { content: outbound.text }
      if (outbound.replyToMessageId !== undefined && outbound.replyToMessageId !== "") {
        body["message_reference"] = { message_id: outbound.replyToMessageId }
      }
      const res: HermesHttpResponse = await ctx.fetcher({
        url: `${apiBase()}/channels/${encodeURIComponent(target)}/messages`,
        method: "POST",
        headers: { Authorization: `Bot ${ctx.secret()}`, "Content-Type": "application/json" },
        body,
      }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
      if (res.status < 200 || res.status >= 300) {
        const retry = parseRetryAfterSeconds(rec(res.json), res.headers)
        return deliveryFailure("discord send", res.status, retry)
      }
      const id = strOf(rec(res.json)["id"])
      return { ok: true, ...(id !== "" ? { messageId: id } : {}) }
    },
    async getChatInfo(chatId) {
      if (ctx.secret() === "") return null
      const res: HermesHttpResponse = await ctx.fetcher({
        url: `${apiBase()}/channels/${encodeURIComponent(chatId)}`,
        method: "GET",
        headers: { Authorization: `Bot ${ctx.secret()}` },
      }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
      if (res.status < 200 || res.status >= 300) return null
      const data = rec(res.json)
      const typeNum = numOf(data["type"])
      return {
        name: strOf(data["name"]) || chatId,
        type: typeNum === 1 ? "dm" : typeNum === 4 ? "channel" : "group",
        chatId,
      }
    },
    async ingest(payload) {
      if (opts === null) return refusedIngest("discord ingest refused: transport not connected")
      const ok = await dispatchPayload(ctx, opts, payload)
      return acceptedIngest(ok ? 1 : 0)
    },
  }
}

// ---------------------------------------------------------------------------
// slack-socket-mode (Hermes plugins/platforms/slack/adapter.py)
// Socket Mode via slack-bolt (adapter.py:1237 AsyncSocketModeHandler):
// needs SLACK_BOT_TOKEN (xoxb, Web API) + SLACK_APP_TOKEN (xapp,
// Socket Mode connections:write; adapter.py:1001). The socket URL
// comes from POST https://slack.com/api/apps.connections.open with
// the app token. Envelopes {envelope_id,type,payload} are acked by
// returning {envelope_id} (adapter_socket_lifecycle + bolt ack
// semantics, adapter.py:1588-1609 catch-all ack). Outbound is Web
// API chat.postMessage (adapter.py:6668-6672 _slack_json_post to
// https://slack.com/api/<method> with a bearer token).
// ---------------------------------------------------------------------------

export function createSlackTransport(deps: HermesPlatformTransportDeps = {}): HermesIngestTransport {
  const botCtx = makeCtx("slack", { ...deps, envName: deps.envName ?? "SLACK_BOT_TOKEN" })
  // The app (xapp) token is distinct from the bot token: deps.token is
  // always the bot token here, so SLACK_APP_TOKEN comes only from
  // config/env, never from the bot-token dep.
  const appToken = (): string => botCtx.cfgStr("appToken", "SLACK_APP_TOKEN")
  const apiBase = (): string => (deps.baseUrl ?? "").replace(/\/$/, "") || botCtx.cfgStr("apiBase", undefined, "https://slack.com/api").replace(/\/$/, "")
  const socketOpenUrl = (): string => botCtx.cfgStr("socketOpenUrl", undefined, "https://slack.com/api/apps.connections.open")
  let opts: GatewayTransportConnectOptions | null = null
  let socket: HermesWebSocketLike | null = null
  let stopped = true
  let helloResolve: ((ok: boolean) => void) | null = null

  const handleFrame = async (raw: string): Promise<void> => {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      return
    }
    const frame = rec(parsed)
    const type = strOf(frame["type"])
    if (type === "hello") {
      if (helloResolve !== null) {
        const resolve = helloResolve
        helloResolve = null
        resolve(true)
      }
      return
    }
    const envelopeId = strOf(frame["envelope_id"])
    if (envelopeId !== "") {
      socket?.send(JSON.stringify({ envelope_id: envelopeId }))
    }
    if (type === "events_api" && opts !== null) {
      await dispatchPayload(botCtx, opts, frame["payload"])
    }
    if (type === "disconnect" && socket !== null && !stopped) {
      opts?.reportFailure({ error: "slack socket mode disconnect requested by server", retryAfterSeconds: 5 })
    }
  }

  return {
    transportName: "transport:slack-socket-mode",
    async connect(options) {
      opts = options
      const bot = botCtx.secret()
      const app = appToken()
      if (bot === "") {
        options.reportFailure({ error: "slack transport refused: SLACK_BOT_TOKEN is not set (env ref by name only)" })
        return false
      }
      if (app === "") {
        options.reportFailure({ error: "slack transport refused: SLACK_APP_TOKEN is not set (env ref by name only; Socket Mode connections:write)" })
        return false
      }
      const opened: HermesHttpResponse = await botCtx.fetcher({
        url: socketOpenUrl(),
        method: "POST",
        headers: { Authorization: `Bearer ${app}`, "Content-Type": "application/json" },
        body: {},
      }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
      const json = rec(opened.json)
      const wsUrl = strOf(json["url"])
      if (opened.status < 200 || opened.status >= 300 || json["ok"] !== true || wsUrl === "") {
        const code = strOf(json["error"]) || `HTTP ${opened.status}`
        options.reportFailure({ error: `slack transport refused: apps.connections.open failed (${code})` })
        return false
      }
      stopped = false
      const Ctor = deps.webSocketCtor ?? defaultWebSocketCtor()
      let ws: HermesWebSocketLike
      try {
        ws = new Ctor(wsUrl)
      } catch {
        options.reportFailure({ error: "slack transport refused: WebSocket constructor unavailable" })
        return false
      }
      socket = ws
      const helloPromise = new Promise<boolean>((resolve) => {
        helloResolve = resolve
      })
      ws.addEventListener("message", (event: { data?: unknown }) => {
        if (typeof event.data === "string") void handleFrame(event.data)
      })
      const failHello = (): void => {
        if (helloResolve !== null) {
          const resolve = helloResolve
          helloResolve = null
          resolve(false)
        }
      }
      ws.addEventListener("close", failHello)
      ws.addEventListener("error", failHello)
      const hello = await helloPromise
      if (!hello) {
        options.reportFailure({ error: "slack transport refused: socket mode never received hello" })
        stopped = true
        socket = null
        return false
      }
      return true
    },
    async disconnect() {
      stopped = true
      socket?.close()
      socket = null
      opts = null
    },
    async send(outbound) {
      const bot = botCtx.secret()
      if (bot === "") return { ok: false, errorKind: "unknown", error: "slack send refused: SLACK_BOT_TOKEN is not set" }
      const body: Record<string, unknown> = { channel: outbound.chatId, text: outbound.text }
      if (outbound.threadId !== undefined && outbound.threadId !== "") body["thread_ts"] = outbound.threadId
      const res: HermesHttpResponse = await botCtx.fetcher({
        url: `${apiBase()}/chat.postMessage`,
        method: "POST",
        headers: { Authorization: `Bearer ${bot}`, "Content-Type": "application/json" },
        body,
      }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
      const json = rec(res.json)
      if (res.status >= 200 && res.status < 300 && json["ok"] === true) {
        const ts = strOf(json["ts"])
        return { ok: true, ...(ts !== "" ? { messageId: ts } : {}) }
      }
      const code = strOf(json["error"])
      if (code === "channel_not_found") return { ok: false, errorKind: "chat_not_found", error: "slack send chat not found (channel_not_found)" }
      if (code === "not_authed" || code === "invalid_auth" || code === "missing_scope") {
        return { ok: false, errorKind: "forbidden", error: `slack send forbidden (${code})` }
      }
      if (code === "ratelimited" || res.status === 429) {
        return { ok: false, errorKind: "rate_limited", error: "slack send rate limited", retryAfterSeconds: parseRetryAfterSeconds(json, res.headers) ?? 5 }
      }
      return deliveryFailure("slack send", res.status)
    },
    async getChatInfo(chatId) {
      const bot = botCtx.secret()
      if (bot === "") return null
      const res: HermesHttpResponse = await botCtx.fetcher({
        url: `${apiBase()}/conversations.info`,
        method: "POST",
        headers: { Authorization: `Bearer ${bot}`, "Content-Type": "application/json" },
        body: { channel: chatId },
      }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
      const json = rec(res.json)
      if (res.status < 200 || res.status >= 300 || json["ok"] !== true) return null
      const channel = rec(json["channel"])
      return {
        name: strOf(channel["name"]) || chatId,
        type: channel["is_im"] === true ? "dm" : "group",
        chatId,
      }
    },
    async ingest(payload) {
      if (opts === null) return refusedIngest("slack ingest refused: transport not connected")
      const ok = await dispatchPayload(botCtx, opts, payload)
      return acceptedIngest(ok ? 1 : 0)
    },
  }
}

// ---------------------------------------------------------------------------
// mattermost-rest (Hermes plugins/platforms/mattermost/adapter.py)
// Base MATTERMOST_URL, token MATTERMOST_TOKEN as Bearer
// (_auth_header adapter.py:164-165). Connect validates via
// GET /api/v4/users/me (:273), then opens
// {base}/api/v4/websocket and sends the authentication_challenge
// {"seq":1,"action":"authentication_challenge","data":{"token"}}
// (:532-535). "posted" events carry a JSON-string post in data.post
// (:609-616). Send: POST /api/v4/posts {channel_id,message,root_id?}
// (:230,716 in standalone). Chat info: GET /api/v4/channels/{id}
// (:317-322).
// ---------------------------------------------------------------------------

export function createMattermostTransport(deps: HermesPlatformTransportDeps = {}): HermesIngestTransport {
  const ctx = makeCtx("mattermost", { ...deps, envName: deps.envName ?? "MATTERMOST_TOKEN" })
  const baseUrl = (): string => ((deps.baseUrl ?? "") !== "" ? (deps.baseUrl as string) : ctx.cfgStr("serverUrl", "MATTERMOST_URL")).replace(/\/$/, "")
  const wsBase = (): string => baseUrl().replace(/^http/, "ws")
  let opts: GatewayTransportConnectOptions | null = null
  let socket: HermesWebSocketLike | null = null
  let stopped = true
  let botUserId = ""
  let wsResolve: ((ok: boolean) => void) | null = null

  const api = async (method: string, path: string, body?: Record<string, unknown>): Promise<HermesHttpResponse> => {
    return ctx.fetcher({
      url: `${baseUrl()}/api/v4/${path}`,
      method,
      headers: { Authorization: `Bearer ${ctx.secret()}`, "Content-Type": "application/json" },
      ...(body !== undefined ? { body } : {}),
    }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
  }

  const handleFrame = async (raw: string): Promise<void> => {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      return
    }
    const event = rec(parsed)
    if (strOf(event["event"]) !== "posted") return
    const data = rec(event["data"])
    let post: Record<string, unknown> = {}
    try {
      const rawPost: unknown = JSON.parse(strOf(data["post"]) || "{}")
      post = rec(rawPost)
    } catch {
      return
    }
    if (botUserId !== "" && strOf(post["user_id"]) === botUserId) return
    if (strOf(post["type"]) !== "") return
    if (opts !== null) await dispatchPayload(ctx, opts, { post })
  }

  return {
    transportName: "transport:mattermost-rest",
    async connect(options) {
      opts = options
      if (baseUrl() === "" || ctx.secret() === "") {
        options.reportFailure({ error: "mattermost transport refused: MATTERMOST_URL and MATTERMOST_TOKEN are required" })
        return false
      }
      const me = await api("GET", "users/me")
      const meJson = rec(me.json)
      if (me.status < 200 || me.status >= 300 || strOf(meJson["id"]) === "") {
        options.reportFailure({ error: "mattermost transport refused: failed to authenticate - check MATTERMOST_TOKEN and MATTERMOST_URL" })
        return false
      }
      botUserId = strOf(meJson["id"])
      stopped = false
      const Ctor = deps.webSocketCtor ?? defaultWebSocketCtor()
      let ws: HermesWebSocketLike
      try {
        ws = new Ctor(`${wsBase()}/api/v4/websocket`)
      } catch {
        options.reportFailure({ error: "mattermost transport refused: WebSocket constructor unavailable" })
        return false
      }
      socket = ws
      const openPromise = new Promise<boolean>((resolve) => {
        wsResolve = resolve
      })
      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({ seq: 1, action: "authentication_challenge", data: { token: ctx.secret() } }))
        if (wsResolve !== null) {
          const resolve = wsResolve
          wsResolve = null
          resolve(true)
        }
      })
      ws.addEventListener("message", (event: { data?: unknown }) => {
        if (typeof event.data === "string") void handleFrame(event.data)
      })
      const failOpen = (): void => {
        if (wsResolve !== null) {
          const resolve = wsResolve
          wsResolve = null
          resolve(false)
        }
      }
      ws.addEventListener("error", failOpen)
      ws.addEventListener("close", () => {
        failOpen()
        if (!stopped) opts?.reportFailure({ error: "mattermost websocket closed", retryAfterSeconds: 5 })
      })
      const opened = await openPromise
      if (!opened) {
        options.reportFailure({ error: "mattermost transport refused: websocket connection failed" })
        stopped = true
        socket = null
        return false
      }
      return true
    },
    async disconnect() {
      stopped = true
      socket?.close()
      socket = null
      opts = null
    },
    async send(outbound) {
      if (ctx.secret() === "") return { ok: false, errorKind: "unknown", error: "mattermost send refused: MATTERMOST_TOKEN is not set" }
      const body: Record<string, unknown> = { channel_id: outbound.chatId, message: outbound.text }
      const root = outbound.threadId ?? outbound.replyToMessageId
      if (root !== undefined && root !== "") body["root_id"] = root
      body["props"] = { disable_mentions: true }
      const res = await api("POST", "posts", body)
      if (res.status < 200 || res.status >= 300) return deliveryFailure("mattermost send", res.status, parseRetryAfterSeconds(rec(res.json), res.headers))
      const id = strOf(rec(res.json)["id"])
      return { ok: true, ...(id !== "" ? { messageId: id } : {}) }
    },
    async getChatInfo(chatId) {
      const res = await api("GET", `channels/${encodeURIComponent(chatId)}`)
      if (res.status < 200 || res.status >= 300) return { name: chatId, type: "channel", chatId }
      const data = rec(res.json)
      const typeMap: Record<string, string> = { O: "channel", D: "dm", G: "group", P: "group" }
      return {
        name: strOf(data["display_name"]) || strOf(data["name"]) || chatId,
        type: typeMap[strOf(data["type"]) || "O"] ?? "channel",
        chatId,
      }
    },
    async ingest(payload) {
      if (opts === null) return refusedIngest("mattermost ingest refused: transport not connected")
      const ok = await dispatchPayload(ctx, opts, payload)
      return acceptedIngest(ok ? 1 : 0)
    },
  }
}

// ---------------------------------------------------------------------------
// irc-socket (Hermes plugins/platforms/irc/adapter.py)
// Stdlib-style IRC over TCP: optional PASS, NICK, USER registration
// (:176-179), NickServ IDENTIFY PRIVMSG (:188), JOIN (:190), PING ->
// PONG (:280-281), 433 nick-collision retry (:287-292), PRIVMSG
// dispatch with channel address-gate (:306-319). Defaults: port 6697
// TLS / 6667 plain, nickname hermes-bot (:131-132). Send splits to
// the 510-byte PRIVMSG budget minus overhead (:103-105,234-236).
// Credentials: IRC_SERVER_PASSWORD (PASS, plugin.yaml optional_env).
// ---------------------------------------------------------------------------

interface IrcParsedLine {
  prefix: string
  command: string
  params: string[]
}

function parseIrcLine(line: string): IrcParsedLine {
  let rest = line
  let prefix = ""
  if (rest.startsWith(":")) {
    const space = rest.indexOf(" ")
    if (space > 0) {
      prefix = rest.slice(1, space)
      rest = rest.slice(space + 1)
    }
  }
  let trailing = ""
  const bang = rest.indexOf(" :")
  if (bang >= 0) {
    trailing = rest.slice(bang + 2)
    rest = rest.slice(0, bang)
  }
  const parts = rest.split(" ").filter((p) => p !== "")
  const command = parts[0] ?? ""
  const params = [...parts.slice(1)]
  if (trailing !== "" || bang >= 0) params.push(trailing)
  return { prefix, command, params }
}

function ircNickOf(prefix: string): string {
  const bang = prefix.indexOf("!")
  return bang >= 0 ? prefix.slice(0, bang) : prefix
}

export function createIrcTransport(deps: HermesPlatformTransportDeps = {}): HermesIngestTransport {
  const ctx = makeCtx("irc", { ...deps, envName: deps.envName ?? "IRC_SERVER_PASSWORD" })
  const useTls = (): boolean => {
    const cfgVal = ctx.cfgBool("useTls", "IRC_USE_TLS", false)
    if (deps.config?.["useTls"] !== undefined || process.env["IRC_USE_TLS"] !== undefined) return cfgVal
    return true
  }
  const host = (): string => ctx.cfgStr("server", "IRC_SERVER") || ctx.cfgStr("host")
  const port = (): number => ctx.cfgNum("port", "IRC_PORT", useTls() ? 6697 : 6667) ?? (useTls() ? 6697 : 6667)
  const nickname = (): string => ctx.cfgStr("nickname", "IRC_NICKSNAME", "hermes-bot") || "hermes-bot"
  const channels = (): string[] => ctx.cfgStr("channel", "IRC_CHANNEL").split(",").map((c) => c.trim()).filter((c) => c !== "")
  const dial = deps.dialTcp ?? defaultDialTcp
  let opts: GatewayTransportConnectOptions | null = null
  let conn: HermesTcpConnection | null = null
  let stopped = true
  let currentNick = nickname()

  const writeLine = (line: string): void => {
    conn?.write(`${line.replace(/[\r\n\0]/g, " ")}\r\n`)
  }
  const splitForPrivmsg = (content: string, target: string): string[] => {
    const budget = Math.max(16, 510 - Buffer.byteLength(`PRIVMSG ${target} :`, "utf8") - 2)
    const maxLen = Math.min(450, budget)
    const chunks: string[] = []
    for (const paragraph of content.split("\n")) {
      const clean = paragraph.replace(/\r/g, "").replace(/\0/g, "")
      if (clean === "") continue
      let rest = clean
      while (rest.length > maxLen) {
        let cut = rest.lastIndexOf(" ", maxLen)
        if (cut < maxLen * 0.4) cut = maxLen
        chunks.push(rest.slice(0, cut))
        rest = rest.slice(cut).replace(/^\s+/, "")
      }
      if (rest !== "") chunks.push(rest)
    }
    return chunks.length > 0 ? chunks : [""]
  }
  const handleLine = async (line: string): Promise<void> => {
    const parsed = parseIrcLine(line)
    if (parsed.command === "PING") {
      writeLine(`PONG :${parsed.params[0] ?? ""}`)
      return
    }
    if (parsed.command === "433") {
      const match = /_(\d+)$/.exec(currentNick)
      currentNick = match !== null ? `${nickname().replace(/_?\d*$/, "")}_${Number(match[1]) + 1}` : nickname() === currentNick ? `${currentNick}_` : `${currentNick}_1`
      writeLine(`NICK ${currentNick}`)
      return
    }
    if (parsed.command === "NICK" && ircNickOf(parsed.prefix).toLowerCase() === currentNick.toLowerCase()) {
      currentNick = parsed.params[0] ?? currentNick
      return
    }
    if (parsed.command === "PRIVMSG" && parsed.params.length >= 2 && opts !== null) {
      const senderNick = ircNickOf(parsed.prefix)
      if (senderNick.toLowerCase() === currentNick.toLowerCase()) return
      const target = parsed.params[0] ?? ""
      let text = parsed.params[1] ?? ""
      if (text.startsWith("\u0001ACTION ") && text.endsWith("\u0001")) {
        text = `* ${senderNick} ${text.slice(8, -1)}`
      }
      const isChannel = target.startsWith("#") || target.startsWith("&")
      if (isChannel) {
        const prefixes = [`${currentNick}:`, `${currentNick},`, `${currentNick} `]
        const hit = prefixes.find((p) => text.startsWith(p))
        if (hit === undefined) return
        text = text.slice(hit.length).replace(/^\s+/, "")
      }
      await dispatchPayload(ctx, opts, { nick: senderNick, target, text, ts: ctx.now() })
    }
  }

  return {
    transportName: "transport:irc-socket",
    async connect(options) {
      opts = options
      const server = host()
      const chans = channels()
      if (server === "" || chans.length === 0) {
        options.reportFailure({ error: "irc transport refused: IRC_SERVER and IRC_CHANNEL are required" })
        return false
      }
      let established: HermesTcpConnection
      try {
        established = await dial(server, port(), { tls: useTls() })
      } catch {
        options.reportFailure({ error: `irc transport refused: cannot connect to ${server}:${port()}` })
        return false
      }
      conn = established
      stopped = false
      currentNick = nickname()
      const password = ctx.secret()
      if (password !== "") writeLine(`PASS ${password}`)
      writeLine(`NICK ${currentNick}`)
      writeLine(`USER ${currentNick} 0 * :Hermes Agent`)
      const nickserv = ctx.cfgStr("nickservPassword", "IRC_NICKSERV_PASSWORD")
      if (nickserv !== "") {
        writeLine(`PRIVMSG NickServ :IDENTIFY ${nickserv}`)
        await ctx.sleep(2000).catch(() => undefined)
      }
      for (const channel of chans) writeLine(`JOIN ${channel}`)
      const reader = lineReaderFor(established)
      const loop = async (): Promise<void> => {
        for (;;) {
          const line = await reader.nextLine()
          if (line === null) {
            if (!stopped) options.reportFailure({ error: "irc connection closed unexpectedly", retryAfterSeconds: 5 })
            return
          }
          if (stopped) return
          await handleLine(line).catch(() => undefined)
          if (stopped) return
        }
      }
      void loop()
      return true
    },
    async disconnect() {
      stopped = true
      try {
        writeLine("QUIT :Hermes Agent")
      } catch {
        // Socket already gone; close below is authoritative.
      }
      conn?.close()
      conn = null
      opts = null
    },
    async send(outbound) {
      if (conn === null) return { ok: false, errorKind: "transient", error: "irc send refused: not connected", retryAfterSeconds: 5 }
      for (const line of splitForPrivmsg(outbound.text, outbound.chatId)) {
        writeLine(`PRIVMSG ${outbound.chatId} :${line}`)
      }
      return { ok: true }
    },
    async getChatInfo(chatId) {
      return { name: chatId, type: chatId.startsWith("#") || chatId.startsWith("&") ? "group" : "dm", chatId }
    },
    async ingest(payload) {
      if (opts === null) return refusedIngest("irc ingest refused: transport not connected")
      const ok = await dispatchPayload(ctx, opts, payload)
      return acceptedIngest(ok ? 1 : 0)
    },
  }
}

// ---------------------------------------------------------------------------
// email-smtp (Hermes plugins/platforms/email/adapter.py)
// Inbound IMAP poll (imaplib: LOGIN, SELECT INBOX, UID SEARCH
// UNSEEN, UID FETCH RFC822, seen-UID baseline from UID SEARCH ALL at
// connect; adapter.py:547-595,721-756), outbound SMTP (smtplib:
// connect per security mode tls/starttls/plain at :172-183, login,
// send_message at :920-930; defaults SMTP 587 starttls / 465 tls,
// IMAP 993 tls, poll interval 15s at :492-500). The RFC 2971 IMAP ID
// command is sent when advertised (:186-209). Password is
// EMAIL_PASSWORD; address EMAIL_ADDRESS.
// ---------------------------------------------------------------------------

type EmailSecurity = "tls" | "starttls" | "plain"

function emailSecurityOf(value: string, fallback: EmailSecurity): EmailSecurity {
  const normalized = value.trim().toLowerCase()
  if (normalized === "tls" || normalized === "ssl" || normalized === "implicit") return "tls"
  if (normalized === "starttls") return "starttls"
  if (normalized === "plain" || normalized === "none") return "plain"
  return fallback
}

interface ParsedMail {
  messageId: string
  from: string
  subject: string
  body: string
}

function parseMailHeaders(raw: string): ParsedMail {
  const headerEnd = raw.indexOf("\r\n\r\n") >= 0 ? raw.indexOf("\r\n\r\n") : raw.indexOf("\n\n")
  const head = headerEnd >= 0 ? raw.slice(0, headerEnd) : raw
  let body = headerEnd >= 0 ? raw.slice(headerEnd + (raw.startsWith("\r\n\r\n", headerEnd) ? 4 : 2)) : ""
  const headers = new Map<string, string>()
  for (const line of head.split(/\r?\n/)) {
    if (/^[ \t]/.test(line)) continue
    const colon = line.indexOf(":")
    if (colon <= 0) continue
    headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim())
  }
  const contentType = (headers.get("content-type") ?? "").toLowerCase()
  if (contentType.includes("multipart/")) {
    const boundaryMatch = /boundary="?([^";]+)"?/.exec(contentType)
    const boundary = boundaryMatch?.[1] ?? ""
    if (boundary !== "") {
      const parts = body.split(`--${boundary}`)
      for (const part of parts) {
        if (part.toLowerCase().includes("content-type: text/plain")) {
          const partHeadEnd = part.indexOf("\r\n\r\n") >= 0 ? part.indexOf("\r\n\r\n") : part.indexOf("\n\n")
          if (partHeadEnd >= 0) {
            body = part.slice(partHeadEnd + (part.startsWith("\r\n\r\n", partHeadEnd) ? 4 : 2)).trim()
            break
          }
        }
      }
    }
  }
  const fromRaw = headers.get("from") ?? ""
  const angle = /<([^>]+)>/.exec(fromRaw)
  const from = angle !== null && angle[1] !== undefined ? angle[1].trim() : fromRaw.trim()
  return {
    messageId: headers.get("message-id") ?? headers.get("id") ?? "",
    from,
    subject: headers.get("subject") ?? "",
    body: body.trim(),
  }
}

export function createEmailTransport(deps: HermesPlatformTransportDeps = {}): HermesIngestTransport {
  const ctx = makeCtx("email", { ...deps, envName: deps.envName ?? "EMAIL_PASSWORD" })
  const dial = deps.dialTcp ?? defaultDialTcp
  const address = (): string => ctx.cfgStr("address", "EMAIL_ADDRESS")
  const smtpHost = (): string => ctx.cfgStr("smtpHost", "EMAIL_SMTP_HOST")
  const smtpPort = (): number => ctx.cfgNum("smtpPort", "EMAIL_SMTP_PORT", 587) ?? 587
  const imapHost = (): string => ctx.cfgStr("imapHost", "EMAIL_IMAP_HOST")
  const imapPort = (): number => ctx.cfgNum("imapPort", "EMAIL_IMAP_PORT", 993) ?? 993
  const smtpSecurity = (): EmailSecurity => emailSecurityOf(ctx.cfgStr("smtpSecurity", "EMAIL_SMTP_SECURITY"), smtpPort() === 465 ? "tls" : "starttls")
  const imapSecurity = (): EmailSecurity => emailSecurityOf(ctx.cfgStr("imapSecurity", "EMAIL_IMAP_SECURITY"), "tls")
  const pollIntervalMs = (ctx.cfgNum("pollIntervalSec", "EMAIL_POLL_INTERVAL", 15) ?? 15) * 1000
  let opts: GatewayTransportConnectOptions | null = null
  let stopped = true
  const seenUids = new Set<string>()
  const threadContext = new Map<string, { subject: string; messageId: string }>()

  const smtpRead = async (reader: LineReader): Promise<{ code: number; lines: string[] }> => {
    const lines: string[] = []
    let code = 0
    for (;;) {
      const line = await reader.nextLine()
      if (line === null) return { code, lines }
      lines.push(line)
      const match = /^(\d{3})([ -])/.exec(line)
      if (match === null) {
        code = Number(line.slice(0, 3))
        return { code: Number.isFinite(code) ? code : 0, lines }
      }
      code = Number(match[1])
      if (match[2] === " ") return { code, lines }
    }
  }

  const smtpSession = async (hostName: string, portNum: number, security: EmailSecurity): Promise<{ conn: HermesTcpConnection; reader: LineReader }> => {
    const conn = await dial(hostName, portNum, { tls: security === "tls" })
    const reader = lineReaderFor(conn)
    const greeting = await smtpRead(reader)
    if (greeting.code !== 220) {
      conn.close()
      throw new Error(`smtp greeting refused (HTTP-like code ${greeting.code})`)
    }
    const ehlo = async (): Promise<string[]> => {
      conn.write("EHLO hermes-port\r\n")
      const res = await smtpRead(reader)
      if (res.code !== 250) throw new Error(`smtp EHLO refused (code ${res.code})`)
      return res.lines
    }
    let caps = await ehlo()
    if (security === "starttls") {
      const advertised = caps.some((line) => line.toUpperCase().includes("STARTTLS"))
      if (!advertised) throw new Error("smtp STARTTLS required by configuration but not advertised by server")
      if (conn.upgradeTls === undefined) throw new Error("smtp STARTTLS required but the TCP dialer cannot upgrade to TLS")
      conn.write("STARTTLS\r\n")
      const started = await smtpRead(reader)
      if (started.code !== 220) throw new Error(`smtp STARTTLS refused (code ${started.code})`)
      await conn.upgradeTls(hostName)
      caps = await ehlo()
    }
    void caps
    return { conn, reader }
  }

  const smtpLogin = async (conn: HermesTcpConnection, reader: LineReader): Promise<number> => {
    conn.write("AUTH LOGIN\r\n")
    const first = await smtpRead(reader)
    if (first.code !== 334) return first.code
    conn.write(`${Buffer.from(address(), "utf8").toString("base64")}\r\n`)
    const second = await smtpRead(reader)
    if (second.code !== 334) return second.code
    conn.write(`${Buffer.from(ctx.secret(), "utf8").toString("base64")}\r\n`)
    const done = await smtpRead(reader)
    return done.code
  }

  const smtpSendMessage = async (toAddr: string, subject: string, body: string, inReplyTo: string): Promise<void> => {
    const { conn, reader } = await smtpSession(smtpHost(), smtpPort(), smtpSecurity())
    try {
      const loginCode = await smtpLogin(conn, reader)
      if (loginCode !== 235) throw new Error(`smtp authentication refused (code ${loginCode})`)
      conn.write(`MAIL FROM:<${address()}>\r\n`)
      const mailFrom = await smtpRead(reader)
      if (mailFrom.code !== 250) throw new Error(`smtp MAIL FROM refused (code ${mailFrom.code})`)
      conn.write(`RCPT TO:<${toAddr}>\r\n`)
      const rcpt = await smtpRead(reader)
      if (rcpt.code !== 250 && rcpt.code !== 251) throw new Error(`smtp RCPT TO refused (code ${rcpt.code})`)
      conn.write("DATA\r\n")
      const data = await smtpRead(reader)
      if (data.code !== 354) throw new Error(`smtp DATA refused (code ${data.code})`)
      const messageId = `<hermes-${randomBytes(6).toString("hex")}@${address().split("@")[1] ?? "localhost"}>`
      const lines = [
        `From: ${address()}`,
        `To: ${toAddr}`,
        `Subject: ${subject}`,
        `Date: ${new Date(ctx.now()).toUTCString()}`,
        `Message-ID: ${messageId}`,
        ...(inReplyTo !== "" ? [`In-Reply-To: ${inReplyTo}`, `References: ${inReplyTo}`] : []),
        "",
        ...body.split("\n").map((line) => (line.startsWith(".") ? `.${line}` : line)),
        ".",
      ]
      conn.write(`${lines.join("\r\n")}\r\n`)
      const sent = await smtpRead(reader)
      if (sent.code !== 250) throw new Error(`smtp message refused (code ${sent.code})`)
      conn.write("QUIT\r\n")
      await smtpRead(reader).catch(() => ({ code: 0, lines: [] as string[] }))
    } finally {
      conn.close()
    }
  }

  let tagCounter = 0
  const imapCommand = async (conn: HermesTcpConnection, reader: LineReader, command: string): Promise<{ tagged: string; lines: string[]; fetches: ParsedMail[] }> => {
    const tag = `a${(tagCounter += 1)}`
    conn.write(`${tag} ${command}\r\n`)
    const lines: string[] = []
    const fetches: ParsedMail[] = []
    for (;;) {
      const line = await reader.nextLine()
      if (line === null) return { tagged: "", lines, fetches }
      if (line.startsWith(`${tag} `)) return { tagged: line, lines, fetches }
      lines.push(line)
      const literal = /\{(\d+)\}\s*$/.exec(line)
      if (literal !== null && literal[1] !== undefined) {
        const raw = await reader.readExact(Number(literal[1]))
        fetches.push(parseMailHeaders(raw))
        const rest = await reader.nextLine()
        void rest
      }
    }
  }

  const imapSession = async (): Promise<{ conn: HermesTcpConnection; reader: LineReader }> => {
    const security = imapSecurity()
    const conn = await dial(imapHost(), imapPort(), { tls: security === "tls" })
    const reader = lineReaderFor(conn)
    const greeting = await reader.nextLine()
    if (greeting === null || !greeting.includes("OK")) {
      conn.close()
      throw new Error("imap greeting refused")
    }
    if (security === "starttls") {
      conn.write("a0 STARTTLS\r\n")
      const started = await reader.nextLine()
      if (started === null || !started.includes("OK")) {
        conn.close()
        throw new Error("imap STARTTLS refused")
      }
      if (conn.upgradeTls === undefined) {
        conn.close()
        throw new Error("imap STARTTLS required but the TCP dialer cannot upgrade to TLS")
      }
      reader.discardBuffered()
      await conn.upgradeTls(imapHost())
    }
    const login = await imapCommand(conn, reader, `LOGIN "${address().replace(/["\\]/g, "")}" "${ctx.secret().replace(/["\\]/g, "")}"`)
    if (!login.tagged.includes(" OK")) {
      conn.close()
      throw new Error("imap login refused")
    }
    const caps = greeting.toUpperCase()
    if (caps.includes(" ID")) {
      await imapCommand(conn, reader, `ID ("name" "hermes-agent" "version" "omo")`).catch(() => ({ tagged: "", lines: [], fetches: [] }))
    }
    const selected = await imapCommand(conn, reader, "SELECT INBOX")
    if (!selected.tagged.includes(" OK")) {
      conn.close()
      throw new Error("imap SELECT INBOX refused")
    }
    return { conn, reader }
  }

  const imapPollOnce = async (options: GatewayTransportConnectOptions): Promise<void> => {
    const { conn, reader } = await imapSession()
    try {
      const search = await imapCommand(conn, reader, "UID SEARCH UNSEEN")
      const uidLine = search.lines.find((line) => line.startsWith("* SEARCH")) ?? ""
      const uids = uidLine.replace("* SEARCH", "").trim().split(/\s+/).filter((uid) => uid !== "")
      for (const uid of uids) {
        if (seenUids.has(uid)) continue
        const fetched = await imapCommand(conn, reader, `UID FETCH ${uid} (RFC822)`)
        seenUids.add(uid)
        const mail = fetched.fetches[0]
        if (mail === undefined || mail.from === "") continue
        threadContext.set(mail.from, { subject: mail.subject, messageId: mail.messageId })
        const payload = { message_id: mail.messageId || uid, from: mail.from, subject: mail.subject, body: mail.body }
        await dispatchPayload(ctx, options, payload)
      }
    } finally {
      try {
        conn.write("a99 LOGOUT\r\n")
      } catch {
        // Close below is authoritative.
      }
      conn.close()
    }
  }

  return {
    transportName: "transport:email-smtp",
    async connect(options) {
      opts = options
      const required: Array<[string, string]> = [
        ["EMAIL_ADDRESS", address()],
        ["EMAIL_PASSWORD", ctx.secret()],
        ["EMAIL_SMTP_HOST", smtpHost()],
      ]
      const missing = required.find(([, value]) => value === "")
      if (missing !== undefined) {
        options.reportFailure({ error: `email transport refused: ${missing[0]} is required` })
        return false
      }
      try {
        const { conn, reader } = await smtpSession(smtpHost(), smtpPort(), smtpSecurity())
        try {
          const loginCode = await smtpLogin(conn, reader)
          if (loginCode !== 235) {
            options.reportFailure({ error: `email transport refused: SMTP authentication failed (code ${loginCode}); check EMAIL_PASSWORD` })
            conn.close()
            return false
          }
          conn.write("QUIT\r\n")
          await smtpRead(reader).catch(() => ({ code: 0, lines: [] as string[] }))
        } finally {
          conn.close()
        }
      } catch {
        options.reportFailure({ error: "email transport refused: SMTP connection failed; check EMAIL_SMTP_HOST/EMAIL_SMTP_PORT" })
        return false
      }
      if (imapHost() !== "") {
        try {
          const { conn, reader } = await imapSession()
          try {
            const baseline = await imapCommand(conn, reader, "UID SEARCH ALL")
            const uidLine = baseline.lines.find((line) => line.startsWith("* SEARCH")) ?? ""
            for (const uid of uidLine.replace("* SEARCH", "").trim().split(/\s+/).filter((u) => u !== "")) seenUids.add(uid)
          } finally {
            conn.close()
          }
        } catch {
          options.reportFailure({ error: "email transport refused: IMAP connection failed; check EMAIL_IMAP_HOST/EMAIL_PASSWORD" })
          return false
        }
        stopped = false
        const loop = async (): Promise<void> => {
          while (!stopped) {
            await ctx.sleep(pollIntervalMs)
            if (stopped) return
            try {
              await imapPollOnce(options)
            } catch {
              if (!stopped) options.reportFailure({ error: "email IMAP poll error", retryAfterSeconds: 5 })
            }
          }
        }
        void loop()
      }
      return true
    },
    async disconnect() {
      stopped = true
      opts = null
    },
    async send(outbound) {
      const stored = threadContext.get(outbound.chatId)
      const toAddr = outbound.chatId.includes("@") ? outbound.chatId : stored !== undefined ? outbound.chatId : outbound.chatId
      if (!toAddr.includes("@")) {
        return { ok: false, errorKind: "chat_not_found", error: "email send refused: chat id is not a recipient address" }
      }
      const subject = stored !== undefined && stored.subject !== "" ? (stored.subject.startsWith("Re:") ? stored.subject : `Re: ${stored.subject}`) : "Re: (no subject)"
      try {
        await smtpSendMessage(toAddr, subject, outbound.text, stored?.messageId ?? "")
      } catch (error) {
        const message = redactSecret(error instanceof Error ? error.message : String(error), ctx.secret())
        if (message.includes("authentication refused")) return { ok: false, errorKind: "forbidden", error: "email send forbidden: SMTP authentication refused" }
        if (message.includes("RCPT")) return { ok: false, errorKind: "chat_not_found", error: "email send refused: recipient rejected by SMTP server" }
        return { ok: false, errorKind: "transient", error: "email send failed (SMTP transport)", retryAfterSeconds: 5 }
      }
      return { ok: true }
    },
    async getChatInfo(chatId) {
      return { name: chatId, type: "dm", chatId }
    },
    async ingest(payload) {
      if (opts === null) return refusedIngest("email ingest refused: transport not connected")
      const mail = isRecord(payload) ? rec(payload) : {}
      const from = strOf(mail["from"] ?? mail["From"])
      if (from !== "") threadContext.set(from, { subject: strOf(mail["subject"] ?? mail["Subject"]), messageId: strOf(mail["message_id"]) })
      const ok = await dispatchPayload(ctx, opts, payload)
      return acceptedIngest(ok ? 1 : 0)
    },
  }
}

// ---------------------------------------------------------------------------
// google-chat-rest (Hermes plugins/platforms/google_chat/adapter.py)
// Outbound: POST https://chat.googleapis.com/v1/{space}/messages with
// a Bearer service-account token (adapter.py:1846-1847 standalone
// send; scopes chat.bot + pubsub at :150). The SA JSON
// (GOOGLE_CHAT_SERVICE_ACCOUNT_JSON) mints tokens via the standard
// OAuth2 JWT-bearer grant at the SA token_uri
// (Credentials.from_service_account_info, adapter.py:291). Inbound
// arrives as authenticated HTTP callbacks or Pub/Sub push envelopes
// (adapter.py:850-859 _on_pubsub_message); a Google-identity verifier
// hook mirrors the HTTP-events bearer checks (:928-940) when the
// host injects one. Chat info: spaces().get (adapter.py:1649-1662).
// ---------------------------------------------------------------------------

export function createGoogleChatTransport(deps: HermesPlatformTransportDeps = {}): HermesIngestTransport {
  const ctx = makeCtx("google_chat", { ...deps, envName: deps.envName ?? "GOOGLE_CHAT_SERVICE_ACCOUNT_JSON" })
  const apiBase = (): string => (deps.baseUrl ?? "").replace(/\/$/, "") || "https://chat.googleapis.com/v1"
  const tokenUrl = (): string => ctx.cfgStr("tokenUrl", undefined, "https://oauth2.googleapis.com/token")
  let opts: GatewayTransportConnectOptions | null = null
  let cachedToken = ""
  let cachedExpiryMs = 0

  const mintServiceAccountToken = async (saJsonRaw: string): Promise<string> => {
    const sa = rec(JSON.parse(saJsonRaw) as unknown)
    const clientEmail = strOf(sa["client_email"])
    const privateKey = strOf(sa["private_key"])
    if (clientEmail === "" || privateKey === "") throw new Error("service account JSON missing client_email/private_key")
    const uri = strOf(sa["token_uri"]) || tokenUrl()
    const nowSec = Math.floor(ctx.now() / 1000)
    const header = base64UrlEncode(Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" }), "utf8"))
    const claims = base64UrlEncode(Buffer.from(JSON.stringify({
      iss: clientEmail,
      scope: "https://www.googleapis.com/auth/chat.bot https://www.googleapis.com/auth/pubsub",
      aud: uri,
      exp: nowSec + 3600,
      iat: nowSec,
    }), "utf8"))
    const signingInput = `${header}.${claims}`
    const signature = cryptoSign("RSA-SHA256", Buffer.from(signingInput, "utf8"), privateKey)
    const assertion = `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`
    const res: HermesHttpResponse = await ctx.fetcher({
      url: uri,
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: formBody({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
    })
    if (res.status < 200 || res.status >= 300) throw new Error(`token exchange HTTP ${res.status}`)
    const json = rec(res.json)
    const accessToken = strOf(json["access_token"])
    if (accessToken === "") throw new Error("token exchange response missing access_token")
    const expiresIn = numOf(json["expires_in"]) ?? 3600
    cachedToken = accessToken
    cachedExpiryMs = ctx.now() + expiresIn * 1000
    return accessToken
  }

  const accessToken = async (): Promise<string> => {
    const raw = ctx.secret()
    if (raw.trim().startsWith("{")) {
      if (cachedToken !== "" && cachedExpiryMs - ctx.now() > 60_000) return cachedToken
      return mintServiceAccountToken(raw)
    }
    return raw
  }

  const spacePath = (chatId: string): string => (chatId.startsWith("spaces/") || chatId.startsWith("users/") ? chatId : `spaces/${chatId}`)

  return {
    transportName: "transport:google-chat-rest",
    async connect(options) {
      opts = options
      if (ctx.secret() === "") {
        options.reportFailure({ error: "google chat transport refused: GOOGLE_CHAT_SERVICE_ACCOUNT_JSON is not set (env ref by name only)" })
        return false
      }
      try {
        await accessToken()
      } catch {
        options.reportFailure({ error: "google chat transport refused: service account token mint failed; check GOOGLE_CHAT_SERVICE_ACCOUNT_JSON" })
        return false
      }
      return true
    },
    async disconnect() {
      opts = null
    },
    async send(outbound) {
      let token: string
      try {
        token = await accessToken()
      } catch {
        return { ok: false, errorKind: "unknown", error: "google chat send refused: no access token (check GOOGLE_CHAT_SERVICE_ACCOUNT_JSON)" }
      }
      if (token === "") return { ok: false, errorKind: "unknown", error: "google chat send refused: GOOGLE_CHAT_SERVICE_ACCOUNT_JSON is not set" }
      const body: Record<string, unknown> = { text: outbound.text }
      const thread = outbound.threadId ?? outbound.chatId
      if (thread !== "" && thread !== outbound.chatId) body["thread"] = { name: thread }
      else if (outbound.threadId !== undefined && outbound.threadId !== "") body["thread"] = { name: outbound.threadId }
      const res: HermesHttpResponse = await ctx.fetcher({
        url: `${apiBase()}/${spacePath(outbound.chatId)}/messages`,
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body,
      }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
      if (res.status < 200 || res.status >= 300) return deliveryFailure("google chat send", res.status)
      const name = strOf(rec(res.json)["name"])
      return { ok: true, ...(name !== "" ? { messageId: name } : {}) }
    },
    async getChatInfo(chatId) {
      let token = ""
      try {
        token = await accessToken()
      } catch {
        return { name: chatId, type: "group", chatId }
      }
      if (token === "") return { name: chatId, type: "group", chatId }
      const res: HermesHttpResponse = await ctx.fetcher({
        url: `${apiBase()}/${spacePath(chatId)}`,
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
      if (res.status < 200 || res.status >= 300) return { name: chatId, type: "group", chatId }
      const info = rec(res.json)
      const spaceType = strOf(info["spaceType"] || info["type"]).toUpperCase()
      return {
        name: strOf(info["displayName"]) || chatId,
        type: spaceType === "DIRECT_MESSAGE" || spaceType === "DM" ? "dm" : "group",
        chatId,
      }
    },
    async ingest(payload, ingestOpts) {
      if (opts === null) return refusedIngest("google chat ingest refused: transport not connected")
      const verifier = deps.config?.["verifyBearer"]
      if (typeof verifier === "function") {
        const auth = headerOf(ingestOpts?.headers, "authorization")
        let ok = false
        try {
          ok = Boolean(await (verifier as (authHeader: string) => Promise<boolean>)(auth))
        } catch {
          ok = false
        }
        if (!ok) return refusedIngest("google chat ingest refused: Google bearer verification failed")
      }
      let event: unknown = payload
      const root = rec(payload)
      const pubsubMessage = rec(root["message"])
      const dataB64 = strOf(pubsubMessage["data"])
      if (dataB64 !== "" && root["subscription"] !== undefined) {
        try {
          event = JSON.parse(Buffer.from(dataB64, "base64").toString("utf8")) as unknown
        } catch {
          return refusedIngest("google chat ingest refused: malformed Pub/Sub payload")
        }
      }
      const ok = await dispatchPayload(ctx, opts, event)
      return acceptedIngest(ok ? 1 : 0)
    },
  }
}

// ---------------------------------------------------------------------------
// line-webhook (Hermes plugins/platforms/line/adapter.py)
// Webhook at /line/webhook with X-Line-Signature =
// base64(HMAC-SHA256(channel_secret, raw body)) constant-time
// (verify_line_signature adapter.py:139-148; LINE_CHANNEL_SECRET).
// Reply tokens are single-use ~60s (stashed 50s at :62,555-556);
// outbound prefers POST https://api.line.me/v2/bot/message/reply,
// falling back to /v2/bot/message/push (:54-55,895-907), Bearer
// LINE_CHANNEL_ACCESS_TOKEN (:231). Chat info is inferred from the
// ID prefix U/C/R (:696-699).
// ---------------------------------------------------------------------------

const LINE_REPLY_TOKEN_TTL_MS = 50_000

export function createLineTransport(deps: HermesPlatformTransportDeps = {}): HermesIngestTransport {
  const ctx = makeCtx("line", { ...deps, envName: deps.envName ?? "LINE_CHANNEL_ACCESS_TOKEN" })
  const apiBase = (): string => ((deps.baseUrl ?? "") !== "" ? (deps.baseUrl as string) : "https://api.line.me").replace(/\/$/, "")
  const channelSecret = (): string => ctx.cfgStr("channelSecret", "LINE_CHANNEL_SECRET")
  let opts: GatewayTransportConnectOptions | null = null
  const replyTokens = new Map<string, { token: string; expiresAtMs: number }>()

  const consumeReplyToken = (chatId: string): string => {
    const stored = replyTokens.get(chatId)
    if (stored === undefined) return ""
    replyTokens.delete(chatId)
    return stored.expiresAtMs > ctx.now() ? stored.token : ""
  }

  const postMessages = async (path: string, body: Record<string, unknown>): Promise<HermesHttpResponse> => {
    return ctx.fetcher({
      url: `${apiBase()}${path}`,
      method: "POST",
      headers: { Authorization: `Bearer ${ctx.secret()}`, "Content-Type": "application/json" },
      body,
    }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
  }

  return {
    transportName: "transport:line-webhook",
    async connect(options) {
      opts = options
      if (ctx.secret() === "") {
        options.reportFailure({ error: "line transport refused: LINE_CHANNEL_ACCESS_TOKEN is not set (env ref by name only)" })
        return false
      }
      if (channelSecret() === "") {
        options.reportFailure({ error: "line transport refused: LINE_CHANNEL_SECRET is not set (required for X-Line-Signature verification)" })
        return false
      }
      return true
    },
    async disconnect() {
      opts = null
      replyTokens.clear()
    },
    async send(outbound) {
      if (ctx.secret() === "") return { ok: false, errorKind: "unknown", error: "line send refused: LINE_CHANNEL_ACCESS_TOKEN is not set" }
      const messages = [{ type: "text", text: outbound.text }]
      const replyToken = consumeReplyToken(outbound.chatId)
      if (replyToken !== "") {
        const replyRes = await postMessages("/v2/bot/message/reply", { replyToken, messages })
        if (replyRes.status >= 200 && replyRes.status < 300) return { ok: true }
      }
      const pushRes = await postMessages("/v2/bot/message/push", { to: outbound.chatId, messages })
      if (pushRes.status >= 200 && pushRes.status < 300) return { ok: true }
      return deliveryFailure("line send", pushRes.status)
    },
    async getChatInfo(chatId) {
      const type = chatId.startsWith("U") ? "dm" : chatId.startsWith("C") ? "group" : chatId.startsWith("R") ? "channel" : "dm"
      return { name: chatId, type, chatId }
    },
    async ingest(payload, ingestOpts) {
      if (opts === null) return refusedIngest("line ingest refused: transport not connected")
      const secret = channelSecret()
      if (secret === "") return refusedIngest("line ingest refused: LINE_CHANNEL_SECRET is not set")
      const rawBody = ingestOpts?.rawBody
      const rawText = typeof rawBody === "string" ? rawBody : rawBody !== undefined ? Buffer.from(rawBody).toString("utf8") : typeof payload === "string" ? payload : JSON.stringify(payload)
      const expected = createHmac("sha256", secret).update(rawText, "utf8").digest("base64")
      const presented = headerOf(ingestOpts?.headers, "x-line-signature")
      if (presented === "" || !timingSafeStringEqual(presented, expected)) {
        return refusedIngest("line ingest refused: invalid X-Line-Signature")
      }
      let parsed: unknown = payload
      if (typeof payload === "string") {
        try {
          parsed = JSON.parse(payload) as unknown
        } catch {
          return refusedIngest("line ingest refused: invalid JSON payload")
        }
      }
      const events = listOf(rec(parsed)["events"])
      const items = events.length > 0 ? events : [parsed]
      let dispatched = 0
      for (const item of items) {
        const ev = rec(item)
        const source = rec(ev["source"])
        const chatId = strOf(source["groupId"]) || strOf(source["roomId"]) || strOf(source["userId"])
        const replyToken = strOf(ev["replyToken"])
        if (chatId !== "" && replyToken !== "") {
          replyTokens.set(chatId, { token: replyToken, expiresAtMs: ctx.now() + LINE_REPLY_TOKEN_TTL_MS })
        }
        if (await dispatchPayload(ctx, opts, { events: [ev] })) dispatched += 1
      }
      return acceptedIngest(dispatched)
    },
  }
}

// ---------------------------------------------------------------------------
// matrix-mautrix (Hermes plugins/platforms/matrix/adapter.py)
// Hermes drives the homeserver through mautrix; the wire surface is
// the Matrix Client-Server API: sync long-poll
// GET /_matrix/client/v3/sync, send
// PUT /_matrix/client/v3/rooms/{roomId}/send/m.room.message/{txn}
// (standalone send adapter.py:2992-2999, txn hermes_<ms>_<rand>,
// Bearer MATRIX_ACCESS_TOKEN), whoami for self-filtering.
// Homeserver MATRIX_HOMESERVER.
// ---------------------------------------------------------------------------

export function createMatrixTransport(deps: HermesPlatformTransportDeps = {}): HermesIngestTransport {
  const ctx = makeCtx("matrix", { ...deps, envName: deps.envName ?? "MATRIX_ACCESS_TOKEN" })
  const homeserver = (): string => ((deps.baseUrl ?? "") !== "" ? (deps.baseUrl as string) : ctx.cfgStr("homeserver", "MATRIX_HOMESERVER")).replace(/\/$/, "")
  const syncTimeoutMs = ctx.cfgNum("syncTimeoutMs", undefined, 10000) ?? 10000
  const pollIntervalMs = ctx.cfgNum("pollIntervalMs", undefined, 1000) ?? 1000
  let opts: GatewayTransportConnectOptions | null = null
  let stopped = true
  let selfUserId = ""
  let nextBatch = ""
  let txnCounter = 0

  const api = async (method: string, path: string, body?: Record<string, unknown>): Promise<HermesHttpResponse> => {
    return ctx.fetcher({
      url: `${homeserver()}${path}`,
      method,
      headers: { Authorization: `Bearer ${ctx.secret()}`, "Content-Type": "application/json" },
      ...(body !== undefined ? { body } : {}),
    }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
  }

  const pollOnce = async (options: GatewayTransportConnectOptions): Promise<void> => {
    const since = nextBatch !== "" ? `&since=${encodeURIComponent(nextBatch)}` : ""
    const res = await api("GET", `/_matrix/client/v3/sync?timeout=${syncTimeoutMs}${since}`)
    if (res.status < 200 || res.status >= 300) {
      options.reportFailure({ error: `matrix sync failed (HTTP ${res.status})`, retryAfterSeconds: 5 })
      return
    }
    const sync = rec(res.json)
    nextBatch = strOf(sync["next_batch"]) || nextBatch
    const joined = rec(rec(sync["rooms"])["join"])
    for (const [roomId, rawRoom] of Object.entries(joined)) {
      const timeline = listOf(rec(rec(rawRoom)["timeline"])["events"])
      for (const rawEvent of timeline) {
        const event = rec(rawEvent)
        if (strOf(event["type"]) !== "m.room.message") continue
        const content = rec(event["content"])
        if (strOf(content["msgtype"]) !== "m.text") continue
        if (selfUserId !== "" && strOf(event["sender"]) === selfUserId) continue
        await dispatchPayload(ctx, options, { event })
        void roomId
      }
    }
  }

  return {
    transportName: "transport:matrix-mautrix",
    async connect(options) {
      opts = options
      if (homeserver() === "" || ctx.secret() === "") {
        options.reportFailure({ error: "matrix transport refused: MATRIX_HOMESERVER and MATRIX_ACCESS_TOKEN are required" })
        return false
      }
      const whoami = await api("GET", "/_matrix/client/v3/account/whoami")
      if (whoami.status < 200 || whoami.status >= 300) {
        options.reportFailure({ error: `matrix transport refused: homeserver authentication failed (HTTP ${whoami.status}); check MATRIX_ACCESS_TOKEN` })
        return false
      }
      selfUserId = strOf(rec(whoami.json)["user_id"])
      stopped = false
      const loop = async (): Promise<void> => {
        while (!stopped) {
          try {
            await pollOnce(options)
          } catch {
            if (!stopped) options.reportFailure({ error: "matrix sync transport error (network)", retryAfterSeconds: 5 })
          }
          if (!stopped) await ctx.sleep(pollIntervalMs)
        }
      }
      void loop()
      return true
    },
    async disconnect() {
      stopped = true
      opts = null
    },
    async send(outbound) {
      if (ctx.secret() === "") return { ok: false, errorKind: "unknown", error: "matrix send refused: MATRIX_ACCESS_TOKEN is not set" }
      txnCounter += 1
      const txnId = `hermes_${ctx.now()}_${txnCounter}`
      const content: Record<string, unknown> = { msgtype: "m.text", body: outbound.text }
      if (outbound.replyToMessageId !== undefined && outbound.replyToMessageId !== "") {
        content["m.relates_to"] = { "m.in_reply_to": { event_id: outbound.replyToMessageId } }
      }
      const res = await api("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(outbound.chatId)}/send/m.room.message/${txnId}`, content)
      if (res.status < 200 || res.status >= 300) return deliveryFailure("matrix send", res.status)
      const eventId = strOf(rec(res.json)["event_id"])
      return { ok: true, ...(eventId !== "" ? { messageId: eventId } : {}) }
    },
    async getChatInfo(chatId) {
      const res = await api("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(chatId)}/state/m.room.name/`)
      if (res.status < 200 || res.status >= 300) return { name: chatId, type: "group", chatId }
      const name = strOf(rec(res.json)["name"])
      return { name: name !== "" ? name : chatId, type: "group", chatId }
    },
    async ingest(payload) {
      if (opts === null) return refusedIngest("matrix ingest refused: transport not connected")
      const ok = await dispatchPayload(ctx, opts, payload)
      return acceptedIngest(ok ? 1 : 0)
    },
  }
}

// ---------------------------------------------------------------------------
// ntfy-http (Hermes plugins/platforms/ntfy/adapter.py)
// Subscribe: GET {server}/{topic}/json?poll=false NDJSON stream
// (:160,202-222); publish: POST {server}/{publish_topic} text body
// with X-Tags: hermes-agent echo tag + auth header (:69-75,288-291;
// Bearer or user:pass Basic from NTFY_TOKEN :55-66). Server/topic
// envs NTFY_SERVER_URL (default https://ntfy.sh :44) / NTFY_TOPIC.
// 401/404 on the stream are fatal (:186-200). get_chat_info is the
// topic itself (:301-302).
// ---------------------------------------------------------------------------

export function createNtfyTransport(deps: HermesPlatformTransportDeps = {}): HermesIngestTransport {
  const ctx = makeCtx("ntfy", { ...deps, envName: deps.envName ?? "NTFY_TOKEN" })
  const openStream: HermesStreamOpener = deps.openStream ?? defaultOpenStream
  const server = (): string => ((deps.baseUrl ?? "") !== "" ? (deps.baseUrl as string) : ctx.cfgStr("serverUrl", "NTFY_SERVER_URL", "https://ntfy.sh")).replace(/\/$/, "")
  const topic = (): string => ctx.cfgStr("topic", "NTFY_TOPIC")
  const publishTopic = (): string => ctx.cfgStr("publishTopic", "NTFY_PUBLISH_TOPIC") || topic()
  const authHeaders = (): Record<string, string> => {
    const token = ctx.secret()
    if (token === "") return {}
    if (token.includes(":")) return { Authorization: `Basic ${Buffer.from(token, "utf8").toString("base64")}` }
    return { Authorization: `Bearer ${token}` }
  }
  let opts: GatewayTransportConnectOptions | null = null
  let stopped = true
  let stream: HermesStreamResponse | null = null

  return {
    transportName: "transport:ntfy-http",
    async connect(options) {
      opts = options
      if (topic() === "") {
        options.reportFailure({ error: "ntfy transport refused: NTFY_TOPIC not configured" })
        return false
      }
      let opened: HermesStreamResponse
      try {
        opened = await openStream(`${server()}/${topic()}/json?poll=false`, authHeaders())
      } catch {
        options.reportFailure({ error: "ntfy transport refused: stream connection failed" })
        return false
      }
      if (opened.status === 401) {
        options.reportFailure({ error: "ntfy transport refused: ntfy_unauthorized server rejected auth (401). Check NTFY_TOKEN." })
        return false
      }
      if (opened.status === 404) {
        options.reportFailure({ error: `ntfy transport refused: ntfy_topic_not_found topic '${topic()}' returned 404. Check NTFY_TOPIC.` })
        return false
      }
      if (opened.status < 200 || opened.status >= 300) {
        options.reportFailure({ error: `ntfy transport refused: stream open failed (HTTP ${opened.status})` })
        return false
      }
      stream = opened
      stopped = false
      const loop = async (): Promise<void> => {
        for await (const line of opened.lines) {
          if (stopped) return
          const trimmed = line.trim()
          if (trimmed === "") continue
          let event: Record<string, unknown>
          try {
            event = rec(JSON.parse(trimmed) as unknown)
          } catch {
            continue
          }
          if (strOf(event["event"]) !== "message") continue
          if (listOf(event["tags"]).map(strOf).includes("hermes-agent")) continue
          if (strOf(event["message"]).trim() === "") continue
          await dispatchPayload(ctx, options, event).catch(() => false)
        }
      }
      void loop().catch(() => undefined)
      return true
    },
    async disconnect() {
      stopped = true
      stream?.close()
      stream = null
      opts = null
    },
    async send(outbound) {
      const target = publishTopic() || outbound.chatId
      if (target === "") return { ok: false, errorKind: "unknown", error: "ntfy send refused: NTFY_TOPIC not configured" }
      const headers: Record<string, string> = {
        ...authHeaders(),
        "Content-Type": "text/plain; charset=utf-8",
        "X-Tags": "hermes-agent",
      }
      if (ctx.cfgBool("markdown", "NTFY_MARKDOWN", false)) headers["X-Markdown"] = "true"
      const body = outbound.text.slice(0, 4096)
      const res: HermesHttpResponse = await ctx.fetcher({
        url: `${server()}/${target}`,
        method: "POST",
        headers,
        body,
      }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
      if (res.status < 200 || res.status >= 300) return deliveryFailure("ntfy send", res.status)
      const id = strOf(rec(res.json)["id"])
      return { ok: true, ...(id !== "" ? { messageId: id } : {}) }
    },
    async getChatInfo(chatId) {
      return { name: chatId, type: "dm", chatId }
    },
    async ingest(payload) {
      if (opts === null) return refusedIngest("ntfy ingest refused: transport not connected")
      const ok = await dispatchPayload(ctx, opts, payload)
      return acceptedIngest(ok ? 1 : 0)
    },
  }
}

// ---------------------------------------------------------------------------
// photon-sidecar (Hermes plugins/platforms/photon/adapter.py + sidecar/)
// Hermes delegates to a supervised Node sidecar (sidecar/index.mjs,
// spectrum-ts gRPC stream; spawn argv [node, index.mjs] with
// PHOTON_PROJECT_ID/SECRET, PHOTON_SIDECAR_PORT/BIND/TOKEN and
// PHOTON_SIDECAR_WATCH_STDIN=1 in env, adapter.py:1239-1249). The
// adapter talks HTTP to 127.0.0.1:8789 (default) with header
// X-Hermes-Sidecar-Token (:778-779): readiness POST /healthz (:1278),
// inbound NDJSON GET /inbound (:866-881) shaped
// {messageId, space:{id,type}, sender:{id}, content:{type,text}}
// (:1013-1016), sends POST /send {spaceId,text} (:1695-1698) and
// /send-attachment. Missing `node` refuses by binary name (:1257-1265).
// ---------------------------------------------------------------------------

export function createPhotonTransport(deps: HermesPlatformTransportDeps = {}): HermesIngestTransport {
  const ctx = makeCtx("photon", { ...deps, envName: deps.envName ?? "PHOTON_PROJECT_SECRET" })
  const openStream: HermesStreamOpener = deps.openStream ?? defaultOpenStream
  const runner: HermesCommandRunnerDep = deps.commandRunner ?? createHermesSpeechCommandRunner()
  const projectId = (): string => ctx.cfgStr("projectId", "PHOTON_PROJECT_ID")
  const sidecarPort = ctx.cfgNum("sidecarPort", "PHOTON_SIDECAR_PORT", 8789) ?? 8789
  const sidecarUrl = (): string => ((deps.baseUrl ?? "") !== "" ? (deps.baseUrl as string) : `http://127.0.0.1:${sidecarPort}`).replace(/\/$/, "")
  const sidecarToken = (): string => ctx.cfgStr("sidecarToken", "PHOTON_SIDECAR_TOKEN")
  const headers = (): Record<string, string> => ({ "X-Hermes-Sidecar-Token": sidecarToken() })
  let opts: GatewayTransportConnectOptions | null = null
  let stopped = true
  let stream: HermesStreamResponse | null = null

  const healthz = async (): Promise<boolean> => {
    const res: HermesHttpResponse = await ctx.fetcher({
      url: `${sidecarUrl()}/healthz`,
      method: "POST",
      headers: headers(),
      body: {},
    }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
    return res.status >= 200 && res.status < 300
  }

  const shapeInbound = (raw: unknown): Record<string, unknown> | null => {
    const event = rec(raw)
    const space = rec(event["space"])
    const sender = rec(event["sender"])
    const content = rec(event["content"])
    const spaceId = strOf(space["id"])
    if (spaceId === "" || strOf(event["messageId"]) === "") return null
    if (strOf(content["type"]) === "read" || strOf(content["type"]) === "read_receipt") return null
    return {
      id: strOf(event["messageId"]),
      conversationId: spaceId,
      senderId: strOf(sender["id"]) || strOf(space["phone"]) || spaceId,
      text: strOf(content["text"]),
      chatType: strOf(space["type"]) === "group" ? "group" : "dm",
    }
  }

  return {
    transportName: "transport:photon-sidecar",
    async connect(options) {
      opts = options
      if (projectId() === "" || ctx.secret() === "") {
        options.reportFailure({ error: "photon transport refused: PHOTON_PROJECT_ID and PHOTON_PROJECT_SECRET are required. Run: hermes photon setup" })
        return false
      }
      const autostart = ctx.cfgBool("autostart", "PHOTON_SIDECAR_AUTOSTART", true)
      let ready = await healthz()
      if (!ready && autostart) {
        const script = ctx.cfgStr("sidecarScript", "PHOTON_SIDECAR_SCRIPT", "sidecar/index.mjs")
        const nodeBin = ctx.cfgStr("nodeBin", "PHOTON_NODE_BIN", "node")
        const spawnEnv: Record<string, string> = {
          PATH: process.env["PATH"] ?? "",
          PHOTON_PROJECT_ID: projectId(),
          PHOTON_PROJECT_SECRET: ctx.secret(),
          PHOTON_SIDECAR_PORT: String(sidecarPort),
          PHOTON_SIDECAR_BIND: "127.0.0.1",
          PHOTON_SIDECAR_TOKEN: sidecarToken() !== "" ? sidecarToken() : randomBytes(16).toString("hex"),
          PHOTON_SIDECAR_WATCH_STDIN: "1",
        }
        try {
          void runner.run([nodeBin, script], { env: spawnEnv }).catch(() => undefined)
        } catch {
          options.reportFailure({ error: `photon transport refused: node binary not found (${nodeBin}) - install Node.js 24+ or run hermes pm install node` })
          return false
        }
        const attempts = ctx.cfgNum("readyAttempts", undefined, 75) ?? 75
        for (let i = 0; i < attempts && !ready; i += 1) {
          await ctx.sleep(ctx.cfgNum("readyPollMs", undefined, 200) ?? 200)
          ready = await healthz()
        }
        if (!ready) {
          const spawnError = await runner.run([nodeBin, "--version"], { env: { PATH: process.env["PATH"] ?? "" } }).then(() => false).catch(() => true)
          if (spawnError) {
            options.reportFailure({ error: `photon transport refused: node binary not found (${nodeBin}) - install Node.js 24+ or run hermes pm install node` })
          } else {
            options.reportFailure({ error: "photon transport refused: Photon sidecar did not become ready within the startup window" })
          }
          return false
        }
      }
      if (!ready) {
        options.reportFailure({ error: "photon transport refused: sidecar not reachable and autostart disabled (PHOTON_SIDECAR_AUTOSTART)" })
        return false
      }
      stopped = false
      try {
        const opened = await openStream(`${sidecarUrl()}/inbound`, headers())
        if (opened.status < 200 || opened.status >= 300) throw new Error("inbound open failed")
        stream = opened
        const loop = async (): Promise<void> => {
          for await (const line of opened.lines) {
            if (stopped) return
            const trimmed = line.trim()
            if (trimmed === "") continue
            let parsed: unknown
            try {
              parsed = JSON.parse(trimmed) as unknown
            } catch {
              continue
            }
            const shaped = shapeInbound(parsed)
            if (shaped === null) continue
            await dispatchPayload(ctx, options, shaped).catch(() => false)
          }
        }
        void loop().catch(() => undefined)
      } catch {
        options.reportFailure({ error: "photon transport refused: sidecar inbound stream unavailable" })
        return false
      }
      return true
    },
    async disconnect() {
      stopped = true
      stream?.close()
      stream = null
      opts = null
    },
    async send(outbound) {
      const res: HermesHttpResponse = await ctx.fetcher({
        url: `${sidecarUrl()}/send`,
        method: "POST",
        headers: headers(),
        body: { spaceId: outbound.chatId, text: outbound.text },
      }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
      if (res.status < 200 || res.status >= 300) return deliveryFailure("photon send", res.status)
      const messageId = strOf(rec(res.json)["messageId"])
      return { ok: true, ...(messageId !== "" ? { messageId } : {}) }
    },
    async getChatInfo(chatId) {
      return { name: chatId, type: "dm", chatId }
    },
    async ingest(payload) {
      if (opts === null) return refusedIngest("photon ingest refused: transport not connected")
      const shaped = shapeInbound(payload)
      if (shaped === null) return acceptedIngest(0)
      const ok = await dispatchPayload(ctx, opts, shaped)
      return acceptedIngest(ok ? 1 : 0)
    },
  }
}

// ---------------------------------------------------------------------------
// raft-wake (Hermes plugins/platforms/raft/adapter.py)
// Hermes itself delegates message bodies to the external `raft` CLI:
// the adapter runs a content-free wake endpoint (POST /wake,
// DEFAULT_PATH adapter.py:50), spawns
// `raft --profile <p> agent bridge --wake-adapter wake-channel
// --wake-channel-endpoint <url>` (:380-381) with RAFT_PROFILE +
// RAFT_CHANNEL_TOKEN env (:384), and authenticates bridge calls by
// the x-raft-bridge-token header (:58,426-428). Wake payloads with
// content fields are refused (:460-461); accepted wakes dispatch the
// fixed wake prompt (:60-63,471). send() is a documented no-op
// success because the agent delivers via the raft CLI (:413-416) -
// ported faithfully, not a fake delivery. Missing raft binary only
// warns in Hermes (wake-only mode, :373-375); the ingest path stays
// live and the refusal names the `raft` binary.
// ---------------------------------------------------------------------------

const RAFT_WAKE_PROMPT =
  "Raft wake hint received. New Raft messages may be pending. If you have not read the Raft manual in this session, run `raft manual get raft-cli-overview` before using Raft commands."
const RAFT_CONTENT_FIELDS: ReadonlySet<string> = new Set(["body", "content", "message", "messages", "preview", "snippet", "text"])
const RAFT_WAKE_ID_KEYS = ["eventId", "attemptId", "messageId", "delivery_id", "wake_id", "id"] as const

function raftHasContentField(value: unknown): boolean {
  if (isRecord(value)) {
    return Object.entries(value).some(([key, nested]) => RAFT_CONTENT_FIELDS.has(key.trim().toLowerCase()) || raftHasContentField(nested))
  }
  return Array.isArray(value) && value.some((item) => raftHasContentField(item))
}

export function createRaftTransport(deps: HermesPlatformTransportDeps = {}): HermesIngestTransport {
  const ctx = makeCtx("raft", deps)
  const profile = (): string => ctx.cfgStr("profile", "RAFT_PROFILE")
  const bridgeToken = (): string => {
    const configured = ctx.secret() !== "" ? ctx.secret() : ctx.cfgStr("bridgeToken", "RAFT_BRIDGE_TOKEN")
    return configured
  }
  let generatedToken = ""
  const tokenOf = (): string => {
    const configured = bridgeToken()
    if (configured !== "") return configured
    if (generatedToken === "") generatedToken = randomBytes(32).toString("hex")
    return generatedToken
  }
  const runner: HermesCommandRunnerDep = deps.commandRunner ?? createHermesSpeechCommandRunner()
  let opts: GatewayTransportConnectOptions | null = null
  let wakeCounter = 0

  return {
    transportName: "transport:raft-wake",
    async connect(options) {
      opts = options
      const prof = profile()
      if (prof === "") {
        options.reportFailure({ error: "raft transport refused: RAFT_PROFILE is not set; the raft bridge cannot be spawned without a profile" })
        return false
      }
      const hostName = ctx.cfgStr("host", undefined, "127.0.0.1")
      const portNum = ctx.cfgNum("port", undefined, 0) ?? 0
      const path = ctx.cfgStr("path", undefined, "/wake")
      const endpoint = ctx.cfgStr("wakeEndpoint") || `http://${hostName}:${portNum}${path.startsWith("/") ? path : `/${path}`}`
      const raftBin = ctx.cfgStr("raftBin", "RAFT_CLI_PATH", "raft")
      const spawnEnv: Record<string, string> = {
        PATH: process.env["PATH"] ?? "",
        RAFT_PROFILE: prof,
        RAFT_CHANNEL_TOKEN: tokenOf(),
      }
      try {
        void runner.run([raftBin, "--profile", prof, "agent", "bridge", "--wake-adapter", "wake-channel", "--wake-channel-endpoint", endpoint], { env: spawnEnv }).catch(() => undefined)
      } catch {
        options.reportFailure({ error: "raft transport warning: raft CLI not found in PATH; bridge not spawned - wake-only mode (install the Raft CLI from https://raft.build)" })
      }
      return true
    },
    async disconnect() {
      opts = null
    },
    async send() {
      // Hermes adapter send() is a no-op success: the agent delivers
      // through the raft CLI (adapter.py:413-416). Ported as-is.
      return { ok: true }
    },
    async getChatInfo(chatId) {
      return { name: `raft/${chatId}`, type: "raft", chatId }
    },
    async ingest(payload, ingestOpts) {
      if (opts === null) return refusedIngest("raft ingest refused: transport not connected")
      const presented = headerOf(ingestOpts?.headers, "x-raft-bridge-token")
      if (!timingSafeStringEqual(presented, tokenOf())) {
        return refusedIngest("raft ingest refused: unauthorized bridge token")
      }
      if (!isRecord(payload)) return refusedIngest("raft ingest refused: invalid_payload")
      if (raftHasContentField(payload)) return refusedIngest("raft ingest refused: content_not_allowed (wake payloads are content-free)")
      wakeCounter += 1
      const deliveryId = RAFT_WAKE_ID_KEYS.map((key) => strOf(payload[key])).find((value) => value !== "") ?? `raft-wake-${ctx.now()}-${wakeCounter}`
      const prof = strOf(payload["profile"]) || profile() || "raft"
      await opts.dispatch({
        platform: "raft",
        platformMessageId: deliveryId,
        chatId: prof,
        userId: "raft-bridge",
        chatType: "dm",
        type: "text",
        text: RAFT_WAKE_PROMPT,
        media: [],
        receivedAtMs: ctx.now(),
        promptResponse: payload,
      })
      return acceptedIngest(1)
    },
  }
}

// ---------------------------------------------------------------------------
// signal-cli (Hermes plugins/platforms/signal/adapter.py)
// NOTE: Hermes does NOT drive signal-cli as a subprocess. It talks
// to an external signal-cli daemon in HTTP mode (plugin.yaml:
// "signal-cli daemon in HTTP mode (SSE inbound, JSON-RPC 2.0
// outbound)"): health GET /api/v1/check (:246), inbound SSE
// GET /api/v1/events?account=... (:299), outbound JSON-RPC 2.0
// POST /api/v1/rpc {method:"send",params:{account,message,
// recipient|groupId}} (:612-624,585-590). Base SIGNAL_HTTP_URL
// (default http://127.0.0.1:8080, :190), account SIGNAL_ACCOUNT.
// The daemon binary is signal-cli; an unreachable daemon refuses by
// that binary+URL name, never by spawning a fake.
// ---------------------------------------------------------------------------

export function createSignalTransport(deps: HermesPlatformTransportDeps = {}): HermesIngestTransport {
  const ctx = makeCtx("signal", deps)
  const openStream: HermesStreamOpener = deps.openStream ?? defaultOpenStream
  const httpUrl = (): string => ((deps.baseUrl ?? "") !== "" ? (deps.baseUrl as string) : ctx.cfgStr("httpUrl", "SIGNAL_HTTP_URL", "http://127.0.0.1:8080")).replace(/\/$/, "")
  const account = (): string => ctx.cfgStr("account", "SIGNAL_ACCOUNT")
  let opts: GatewayTransportConnectOptions | null = null
  let stopped = true
  let stream: HermesStreamResponse | null = null
  let rpcCounter = 0

  const rpc = async (method: string, params: Record<string, unknown>): Promise<{ ok: boolean; result: unknown; errorText: string }> => {
    rpcCounter += 1
    const res: HermesHttpResponse = await ctx.fetcher({
      url: `${httpUrl()}/api/v1/rpc`,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: { jsonrpc: "2.0", id: `${method}_${ctx.now()}_${rpcCounter}`, method, params },
    }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
    const root = rec(res.json)
    if (res.status < 200 || res.status >= 300 || root["error"] !== undefined) {
      const err = rec(root["error"])
      return { ok: false, result: undefined, errorText: strOf(err["message"]) || `HTTP ${res.status}` }
    }
    return { ok: true, result: root["result"], errorText: "" }
  }

  return {
    transportName: "transport:signal-cli",
    async connect(options) {
      opts = options
      if (account() === "") {
        options.reportFailure({ error: "signal transport refused: SIGNAL_ACCOUNT is not set (signal-cli daemon account)" })
        return false
      }
      const check: HermesHttpResponse = await ctx.fetcher({
        url: `${httpUrl()}/api/v1/check`,
        method: "GET",
        headers: {},
      }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
      if (check.status < 200 || check.status >= 300) {
        options.reportFailure({ error: `signal transport refused: cannot reach signal-cli daemon at SIGNAL_HTTP_URL (HTTP ${check.status}); start signal-cli daemon --http` })
        return false
      }
      let opened: HermesStreamResponse
      try {
        opened = await openStream(`${httpUrl()}/api/v1/events?account=${encodeURIComponent(account())}`, {})
      } catch {
        options.reportFailure({ error: "signal transport refused: signal-cli daemon SSE stream unavailable (SIGNAL_HTTP_URL)" })
        return false
      }
      if (opened.status < 200 || opened.status >= 300) {
        options.reportFailure({ error: `signal transport refused: signal-cli daemon SSE open failed (HTTP ${opened.status})` })
        return false
      }
      stream = opened
      stopped = false
      const loop = async (): Promise<void> => {
        for await (const line of opened.lines) {
          if (stopped) return
          const trimmed = line.trim()
          if (trimmed === "" || trimmed.startsWith(":")) continue
          const dataText = trimmed.startsWith("data:") ? trimmed.slice(5).trim() : trimmed
          if (dataText === "") continue
          let parsed: unknown
          try {
            parsed = JSON.parse(dataText) as unknown
          } catch {
            continue
          }
          await dispatchPayload(ctx, options, parsed).catch(() => false)
        }
      }
      void loop().catch(() => undefined)
      return true
    },
    async disconnect() {
      stopped = true
      stream?.close()
      stream = null
      opts = null
    },
    async send(outbound) {
      const params: Record<string, unknown> = { account: account(), message: outbound.text }
      if (outbound.chatId.startsWith("group:")) params["groupId"] = outbound.chatId.slice(6)
      else params["recipient"] = [outbound.chatId]
      const res = await rpc("send", params)
      if (!res.ok) {
        if (res.errorText.toLowerCase().includes("rate")) {
          return { ok: false, errorKind: "rate_limited", error: "signal send rate limited", retryAfterSeconds: 5 }
        }
        return { ok: false, errorKind: "transient", error: redactSecret(`signal send failed: ${res.errorText}`, account()), retryAfterSeconds: 5 }
      }
      const timestamp = numOf(rec(res.result)["timestamp"])
      return { ok: true, ...(timestamp !== undefined ? { messageId: String(timestamp) } : {}) }
    },
    async getChatInfo(chatId) {
      if (chatId.startsWith("group:")) return { name: chatId, type: "group", chatId }
      const res = await rpc("getContact", { account: account(), contactAddress: chatId })
      const result = rec(res.result)
      const name = strOf(result["name"]) || strOf(result["profileName"])
      return { name: name !== "" ? name : chatId, type: "dm", chatId }
    },
    async ingest(payload) {
      if (opts === null) return refusedIngest("signal ingest refused: transport not connected")
      const ok = await dispatchPayload(ctx, opts, payload)
      return acceptedIngest(ok ? 1 : 0)
    },
  }
}

// ---------------------------------------------------------------------------
// simplex-ws (Hermes plugins/platforms/simplex/adapter.py)
// Persistent WebSocket to a local simplex-chat daemon
// (SIMPLEX_WS_URL, default ws://127.0.0.1:5225; adapter.py:1-11,184).
// Frames are JSON {corrId, cmd} out (:677) and {corrId, resp{type}}
// or flat events in (:334). newChatItems events carry
// {chatInfo, chatItem:{chatItemId, content:{msgContent:{text}}}}
// (:399-404); contactRequest auto-accepts via "/accept <id>" (:358).
// Text sends are structured `/_send <target> json [...]` commands
// (fire-and-forget, :116-120,696-707; target @contactId / #groupId).
// ---------------------------------------------------------------------------

export function createSimplexTransport(deps: HermesPlatformTransportDeps = {}): HermesIngestTransport {
  const ctx = makeCtx("simplex", deps)
  const wsUrl = (): string => ctx.cfgStr("wsUrl", "SIMPLEX_WS_URL", "ws://127.0.0.1:5225") || deps.baseUrl || "ws://127.0.0.1:5225"
  const autoAccept = ctx.cfgBool("autoAccept", "SIMPLEX_AUTO_ACCEPT", true)
  let opts: GatewayTransportConnectOptions | null = null
  let socket: HermesWebSocketLike | null = null
  let stopped = true
  let corrCounter = 0
  const pending = new Map<string, (resp: Record<string, unknown>) => void>()
  const ownCorrIds = new Set<string>()

  const nextCorrId = (): string => {
    corrCounter += 1
    const id = `hermes-${corrCounter}-${ctx.now()}`
    ownCorrIds.add(id)
    return id
  }
  const sendFrame = (cmd: string): string => {
    const corrId = nextCorrId()
    socket?.send(JSON.stringify({ corrId, cmd }))
    return corrId
  }
  const sendCommandAwait = async (cmd: string, timeoutMs: number): Promise<Record<string, unknown> | null> => {
    const corrId = nextCorrId()
    const response = new Promise<Record<string, unknown>>((resolve) => {
      pending.set(corrId, resolve)
    })
    socket?.send(JSON.stringify({ corrId, cmd }))
    const timeout = ctx.sleep(timeoutMs).then(() => null)
    const winner = await Promise.race([response, timeout])
    pending.delete(corrId)
    return winner
  }

  const shapeChatItem = (item: Record<string, unknown>): Record<string, unknown> | null => {
    const chatInfo = rec(item["chatInfo"])
    const chatItem = rec(item["chatItem"])
    const content = rec(chatItem["content"])
    const msgContent = rec(content["msgContent"])
    const text = strOf(msgContent["text"]) || strOf(content["text"])
    const chatItemId = strOf(chatItem["chatItemId"]) || strOf(item["chatItemId"])
    if (chatItemId === "") return null
    const contact = rec(chatInfo["contact"])
    const groupInfo = rec(chatInfo["groupInfo"])
    const contactId = strOf(contact["contactId"])
    const groupId = strOf(groupInfo["groupId"])
    return {
      chatItem: { chatItemId, content: { text } },
      contact: { contactId: contactId !== "" ? contactId : groupId !== "" ? `group:${groupId}` : "" },
    }
  }

  const handleFrame = async (raw: string): Promise<void> => {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      return
    }
    const frame = rec(parsed)
    const resp = isRecord(frame["resp"]) ? frame["resp"] : frame
    const corrId = strOf(frame["corrId"])
    if (corrId !== "" && pending.has(corrId)) {
      pending.get(corrId)?.(resp)
      pending.delete(corrId)
      return
    }
    if (corrId !== "" && ownCorrIds.has(corrId)) return
    const type = strOf(resp["type"]) || strOf(frame["type"])
    if (type === "contactRequest") {
      if (autoAccept) {
        const reqId = strOf(rec(resp["contactRequest"])["contactRequestId"])
        if (reqId !== "") sendFrame(`/accept ${reqId}`)
      }
      return
    }
    if (opts === null) return
    if (type === "newChatItems") {
      for (const rawItem of listOf(resp["chatItems"])) {
        const shaped = shapeChatItem(rec(rawItem))
        if (shaped !== null) await dispatchPayload(ctx, opts, shaped).catch(() => false)
      }
      return
    }
    if (type === "newChatItem") {
      const shaped = shapeChatItem(resp)
      if (shaped !== null) await dispatchPayload(ctx, opts, shaped).catch(() => false)
    }
  }

  return {
    transportName: "transport:simplex-ws",
    async connect(options) {
      opts = options
      const Ctor = deps.webSocketCtor ?? defaultWebSocketCtor()
      let ws: HermesWebSocketLike
      try {
        ws = new Ctor(wsUrl())
      } catch {
        options.reportFailure({ error: "simplex transport refused: WebSocket constructor unavailable" })
        return false
      }
      socket = ws
      stopped = false
      const opened = await new Promise<boolean>((resolve) => {
        let settled = false
        const done = (ok: boolean): void => {
          if (!settled) {
            settled = true
            resolve(ok)
          }
        }
        ws.addEventListener("open", () => done(true))
        ws.addEventListener("error", () => done(false))
        ws.addEventListener("close", () => done(false))
      })
      ws.addEventListener("message", (event: { data?: unknown }) => {
        if (typeof event.data === "string") void handleFrame(event.data)
      })
      if (!opened) {
        options.reportFailure({ error: "simplex transport refused: cannot reach simplex-chat daemon at SIMPLEX_WS_URL" })
        socket = null
        stopped = true
        return false
      }
      return true
    },
    async disconnect() {
      stopped = true
      socket?.close()
      socket = null
      opts = null
    },
    async send(outbound) {
      if (socket === null) return { ok: false, errorKind: "transient", error: "simplex send refused: not connected", retryAfterSeconds: 5 }
      const target = outbound.chatId.startsWith("group:") ? `#${outbound.chatId.slice(6)}` : `@${outbound.chatId}`
      const items = [{ msgContent: { type: "text", text: outbound.text } }]
      sendFrame(`/_send ${target} json ${JSON.stringify(items)}`)
      return { ok: true }
    },
    async getChatInfo(chatId) {
      const isGroup = chatId.startsWith("group:")
      if (socket === null) return { name: isGroup ? chatId.slice(6) : chatId, type: isGroup ? "group" : "dm", chatId }
      const resp = await sendCommandAwait("/contacts", ctx.cfgNum("contactsTimeoutMs", undefined, 10000) ?? 10000)
      if (resp !== null) {
        for (const raw of listOf(resp["contacts"])) {
          const contact = rec(raw)
          const contactId = strOf(contact["contactId"])
          const profile = rec(contact["profile"])
          if (contactId === chatId) {
            return { name: strOf(profile["displayName"]) || chatId, type: "dm", chatId }
          }
        }
      }
      return { name: isGroup ? chatId.slice(6) : chatId, type: isGroup ? "group" : "dm", chatId }
    },
    async ingest(payload) {
      if (opts === null) return refusedIngest("simplex ingest refused: transport not connected")
      const ok = await dispatchPayload(ctx, opts, payload)
      return acceptedIngest(ok ? 1 : 0)
    },
  }
}

// ---------------------------------------------------------------------------
// teams-botframework (Hermes plugins/platforms/teams/adapter.py)
// Bot Framework: client-credentials token
// POST https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token
// form {grant_type:client_credentials, client_id, client_secret,
// scope:https://api.botframework.com/.default} (:110-113), cached
// until 300s before expiry (:671-695). Sends POST
// {serviceUrl}v3/conversations/{id}/activities
// {type:"message",text,textFormat:"markdown"} (:428,447); service
// URL hosts are allowlisted (:99-103, default
// https://smba.trafficmanager.net/teams/ :98). Inbound JWTs are
// RS256-checked (alg/kid/audience/issuer precheck :235-254,
// audiences app.id / api://app.id / api://botid-app.id :187) with
// signature validation by the SDK JWKS validator (:177-188); this
// port verifies RS256 against the tenant-discovered JWKS directly.
// Credentials: TEAMS_CLIENT_SECRET (TEAMS_CLIENT_ID/_TENANT_ID).
// ---------------------------------------------------------------------------

const TEAMS_DEFAULT_SERVICE_URL = "https://smba.trafficmanager.net/teams/"
const TEAMS_ALLOWED_HOSTS: ReadonlySet<string> = new Set(["smba.trafficmanager.net", "smba.infra.gov.teams.microsoft.us"])
const TEAMS_BOT_ISSUER = "https://api.botframework.com"
const TEAMS_LOGIN_ENDPOINT = "https://login.microsoftonline.com"
const TEAMS_TENANT_RE = /^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/

function decodeJwtSegment(segment: string): Record<string, unknown> {
  const padded = segment.replace(/-/g, "+").replace(/_/g, "/")
  const restored = padded + "=".repeat((4 - (padded.length % 4)) % 4)
  try {
    return rec(JSON.parse(Buffer.from(restored, "base64").toString("utf8")) as unknown)
  } catch {
    return {}
  }
}

export function createTeamsTransport(deps: HermesPlatformTransportDeps = {}): HermesIngestTransport {
  const ctx = makeCtx("teams", { ...deps, envName: deps.envName ?? "TEAMS_CLIENT_SECRET" })
  const clientId = (): string => ctx.cfgStr("clientId", "TEAMS_CLIENT_ID")
  const tenantId = (): string => ctx.cfgStr("tenantId", "TEAMS_TENANT_ID")
  const tokenUrl = (): string => ctx.cfgStr("tokenUrl", undefined, `${TEAMS_LOGIN_ENDPOINT}/${tenantId()}/oauth2/v2.0/token`)
  const serviceUrlOverride = (): string => ((deps.baseUrl ?? "") !== "" ? (deps.baseUrl as string) : ctx.cfgStr("serviceUrl", "TEAMS_SERVICE_URL"))
  let opts: GatewayTransportConnectOptions | null = null
  let cachedToken = ""
  let cachedExpiryMs = 0
  const serviceUrlByChat = new Map<string, string>()
  let jwksCache: Record<string, unknown>[] | null = null

  const acquireToken = async (): Promise<string> => {
    if (cachedToken !== "" && cachedExpiryMs - ctx.now() > 300_000) return cachedToken
    if (clientId() === "" || ctx.secret() === "" || tenantId() === "") {
      throw new Error("missing TEAMS_CLIENT_ID/TEAMS_CLIENT_SECRET/TEAMS_TENANT_ID")
    }
    const res: HermesHttpResponse = await ctx.fetcher({
      url: tokenUrl(),
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: formBody({
        grant_type: "client_credentials",
        client_id: clientId(),
        client_secret: ctx.secret(),
        scope: "https://api.botframework.com/.default",
      }),
    })
    if (res.status < 200 || res.status >= 300) throw new Error(`botframework token request failed (HTTP ${res.status})`)
    const json = rec(res.json)
    const accessToken = strOf(json["access_token"])
    if (accessToken === "") throw new Error("botframework token response missing access_token")
    const expiresIn = numOf(json["expires_in"]) ?? 3600
    cachedToken = accessToken
    cachedExpiryMs = ctx.now() + expiresIn * 1000
    return accessToken
  }

  const validateServiceUrl = (raw: string): string | null => {
    const override = serviceUrlOverride()
    if (override !== "") return override.endsWith("/") ? override : `${override}/`
    let parsed: URL
    try {
      parsed = new URL(raw)
    } catch {
      return null
    }
    if (!TEAMS_ALLOWED_HOSTS.has(parsed.hostname)) return null
    return raw.endsWith("/") ? raw : `${raw}/`
  }

  const loadJwks = async (): Promise<Array<Record<string, unknown>>> => {
    const direct = ctx.cfgStr("jwksUrl")
    let jwksUrl = direct
    if (jwksUrl === "") {
      const discovery = await ctx.fetcher({
        url: `${TEAMS_LOGIN_ENDPOINT}/${tenantId()}/v2.0/.well-known/openid-configuration`,
        method: "GET",
        headers: { Accept: "application/json" },
      }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
      jwksUrl = strOf(rec(discovery.json)["jwks_uri"])
      if (jwksUrl === "") return []
    }
    const res: HermesHttpResponse = await ctx.fetcher({ url: jwksUrl, method: "GET", headers: { Accept: "application/json" } }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
    const keys = listOf(rec(res.json)["keys"])
    return keys.filter(isRecord)
  }

  const verifyServiceJwt = async (authHeader: string): Promise<boolean> => {
    if (!authHeader.startsWith("Bearer ")) return false
    const raw = authHeader.slice("Bearer ".length).trim()
    const parts = raw.split(".")
    if (parts.length !== 3) return false
    const headerSeg = parts[0] ?? ""
    const payloadSeg = parts[1] ?? ""
    const signatureSeg = parts[2] ?? ""
    const header = decodeJwtSegment(headerSeg)
    if (strOf(header["alg"]) !== "RS256") return false
    const kid = strOf(header["kid"])
    if (kid === "") return false
    const claims = decodeJwtSegment(payloadSeg)
    const audiences = Array.isArray(claims["aud"]) ? claims["aud"].map(strOf) : [strOf(claims["aud"])]
    const allowedAudiences = [clientId(), `api://${clientId()}`, `api://botid-${clientId()}`]
    if (!audiences.some((aud) => allowedAudiences.includes(aud))) return false
    const issuer = strOf(claims["iss"])
    const tenant = strOf(claims["tid"])
    const entraIssuerOk =
      TEAMS_TENANT_RE.test(tenant) && (issuer === `${TEAMS_LOGIN_ENDPOINT}/${tenant}/v2.0` || issuer === `https://sts.windows.net/${tenant}/`)
    if (issuer !== TEAMS_BOT_ISSUER && !entraIssuerOk) return false
    const exp = numOf(claims["exp"])
    if (exp === undefined || exp * 1000 <= ctx.now()) return false
    if (jwksCache === null) jwksCache = await loadJwks()
    const jwk = jwksCache.find((key) => strOf(key["kid"]) === kid)
    if (jwk === undefined) {
      jwksCache = await loadJwks()
      const retry = jwksCache.find((key) => strOf(key["kid"]) === kid)
      if (retry === undefined) return false
      return verifyWithJwk(retry, headerSeg, payloadSeg, signatureSeg)
    }
    return verifyWithJwk(jwk, headerSeg, payloadSeg, signatureSeg)
  }

  const verifyWithJwk = (jwk: Record<string, unknown>, headerSeg: string, payloadSeg: string, signatureSeg: string): boolean => {
    try {
      const publicKey = createPublicKey({
        key: { kty: strOf(jwk["kty"]) || "RSA", n: strOf(jwk["n"]), e: strOf(jwk["e"]) },
        format: "jwk",
      })
      const signature = Buffer.from(signatureSeg.replace(/-/g, "+").replace(/_/g, "/"), "base64")
      return cryptoVerify("RSA-SHA256", Buffer.from(`${headerSeg}.${payloadSeg}`, "utf8"), publicKey, signature)
    } catch {
      return false
    }
  }

  return {
    transportName: "transport:teams-botframework",
    async connect(options) {
      opts = options
      if (clientId() === "" || ctx.secret() === "" || tenantId() === "") {
        options.reportFailure({ error: "teams transport refused: TEAMS_CLIENT_ID, TEAMS_CLIENT_SECRET and TEAMS_TENANT_ID are all required" })
        return false
      }
      return true
    },
    async disconnect() {
      opts = null
      cachedToken = ""
      cachedExpiryMs = 0
    },
    async send(outbound) {
      if (clientId() === "" || ctx.secret() === "" || tenantId() === "") {
        return { ok: false, errorKind: "unknown", error: "teams send refused: TEAMS_CLIENT_ID, TEAMS_CLIENT_SECRET and TEAMS_TENANT_ID are all required" }
      }
      const stored = serviceUrlByChat.get(outbound.chatId)
      const serviceUrl = validateServiceUrl(stored ?? serviceUrlOverride() ?? TEAMS_DEFAULT_SERVICE_URL)
      if (serviceUrl === null) {
        return { ok: false, errorKind: "unknown", error: "teams send refused: TEAMS_SERVICE_URL host is not on the Bot Framework allowlist" }
      }
      let token: string
      try {
        token = await acquireToken()
      } catch {
        return { ok: false, errorKind: "transient", error: "teams send failed: Bot Framework token acquisition failed", retryAfterSeconds: 5 }
      }
      const res: HermesHttpResponse = await ctx.fetcher({
        url: `${serviceUrl}v3/conversations/${encodeURIComponent(outbound.chatId)}/activities`,
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: { type: "message", text: outbound.text, textFormat: "markdown" },
      }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
      if (res.status < 200 || res.status >= 300) return deliveryFailure("teams send", res.status)
      const id = strOf(rec(res.json)["id"])
      return { ok: true, ...(id !== "" ? { messageId: id } : {}) }
    },
    async getChatInfo(chatId) {
      return { name: chatId, type: "unknown", chatId }
    },
    async ingest(payload, ingestOpts) {
      if (opts === null) return refusedIngest("teams ingest refused: transport not connected")
      if (strOf(rec(payload)["type"]) !== "message") return acceptedIngest(0)
      const auth = headerOf(ingestOpts?.headers, "authorization")
      const verified = await verifyServiceJwt(auth)
      if (!verified) return refusedIngest("teams ingest refused: Bot Framework JWT validation failed")
      const activity = rec(payload)
      const serviceUrl = strOf(activity["serviceUrl"])
      const conversationId = strOf(rec(activity["conversation"])["id"])
      if (serviceUrl !== "" && conversationId !== "") {
        const validated = validateServiceUrl(serviceUrl)
        if (validated !== null) serviceUrlByChat.set(conversationId, validated)
      }
      const ok = await dispatchPayload(ctx, opts, activity)
      return acceptedIngest(ok ? 1 : 0)
    },
  }
}

// ---------------------------------------------------------------------------
// twilio-rest (Hermes plugins/platforms/sms/adapter.py)
// Outbound: POST https://api.twilio.com/2010-04-01/Accounts/{SID}/
// Messages.json, Basic base64(SID:token), form From/To/Body
// (_messages_endpoint/:63-65, _twilio_form :68-73). Inbound webhook
// /webhooks/twilio validates X-Twilio-Signature =
// base64(HMAC-SHA1(token, url + sorted k+v)) (:199-216) against
// SMS_WEBHOOK_URL (required unless SMS_INSECURE_NO_SIGNATURE=true
// dev-only :114-131). Env creds TWILIO_ACCOUNT_SID /
// TWILIO_AUTH_TOKEN / TWILIO_PHONE_NUMBER.
// ---------------------------------------------------------------------------

export function createTwilioTransport(deps: HermesPlatformTransportDeps = {}): HermesIngestTransport {
  const ctx = makeCtx("sms", { ...deps, envName: deps.envName ?? "TWILIO_AUTH_TOKEN" })
  const accountSid = (): string => ctx.cfgStr("accountSid", "TWILIO_ACCOUNT_SID")
  const fromNumber = (): string => ctx.cfgStr("fromNumber", "TWILIO_PHONE_NUMBER")
  const apiBase = (): string => ((deps.baseUrl ?? "") !== "" ? (deps.baseUrl as string) : "https://api.twilio.com/2010-04-01/Accounts").replace(/\/$/, "")
  const webhookUrl = (): string => ctx.cfgStr("webhookUrl", "SMS_WEBHOOK_URL")
  let opts: GatewayTransportConnectOptions | null = null

  const expectedSignatures = (url: string, params: Record<string, string>): string[] => {
    const data = url + Object.keys(params).sort().map((key) => `${key}${params[key] ?? ""}`).join("")
    const mac = createHmac("sha1", ctx.secret()).update(data, "utf8").digest("base64")
    const signatures = [mac]
    try {
      const parsed = new URL(url)
      const isDefaultPort = (parsed.protocol === "https:" && parsed.port === "443") || (parsed.protocol === "http:" && parsed.port === "80")
      const variant = new URL(url)
      if (isDefaultPort) variant.port = ""
      else if (parsed.port === "") variant.port = parsed.protocol === "https:" ? "443" : "80"
      else return signatures
      const variantData = variant.toString() + Object.keys(params).sort().map((key) => `${key}${params[key] ?? ""}`).join("")
      signatures.push(createHmac("sha1", ctx.secret()).update(variantData, "utf8").digest("base64"))
    } catch {
      return signatures
    }
    return signatures
  }

  return {
    transportName: "transport:twilio-rest",
    async connect(options) {
      opts = options
      if (accountSid() === "" || ctx.secret() === "" || fromNumber() === "") {
        options.reportFailure({ error: "sms transport refused: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_PHONE_NUMBER are required" })
        return false
      }
      const insecure = ctx.cfgBool("insecureNoSignature", "SMS_INSECURE_NO_SIGNATURE", false)
      if (!insecure && webhookUrl() === "") {
        options.reportFailure({ error: "sms transport refused: SMS_WEBHOOK_URL is required for Twilio signature validation (or SMS_INSECURE_NO_SIGNATURE=true, dev only)" })
        return false
      }
      return true
    },
    async disconnect() {
      opts = null
    },
    async send(outbound) {
      if (accountSid() === "" || ctx.secret() === "" || fromNumber() === "") {
        return { ok: false, errorKind: "unknown", error: "twilio send refused: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_PHONE_NUMBER are required" }
      }
      const basic = Buffer.from(`${accountSid()}:${ctx.secret()}`, "ascii").toString("base64")
      const res: HermesHttpResponse = await ctx.fetcher({
        url: `${apiBase()}/${accountSid()}/Messages.json`,
        method: "POST",
        headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/x-www-form-urlencoded" },
        body: formBody({ From: fromNumber(), To: outbound.chatId, Body: outbound.text.replace(/[*_`#]/g, "") }),
      }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
      if (res.status < 200 || res.status >= 300) return deliveryFailure("twilio send", res.status)
      const sid = strOf(rec(res.json)["sid"])
      return { ok: true, ...(sid !== "" ? { messageId: sid } : {}) }
    },
    async getChatInfo(chatId) {
      return { name: chatId, type: "dm", chatId }
    },
    async ingest(payload, ingestOpts) {
      if (opts === null) return refusedIngest("sms ingest refused: transport not connected")
      const params: Record<string, string> = {}
      for (const [key, value] of Object.entries(rec(payload))) {
        params[key] = typeof value === "string" ? value : strOf(value)
      }
      const insecure = ctx.cfgBool("insecureNoSignature", "SMS_INSECURE_NO_SIGNATURE", false)
      if (!insecure) {
        const url = webhookUrl()
        if (url === "") return refusedIngest("sms ingest refused: SMS_WEBHOOK_URL is required for Twilio signature validation")
        const signature = headerOf(ingestOpts?.headers, "x-twilio-signature")
        if (signature === "") return refusedIngest("sms ingest refused: missing X-Twilio-Signature header")
        const expected = expectedSignatures(url, params)
        if (!expected.some((candidate) => timingSafeStringEqual(candidate, signature))) {
          return refusedIngest("sms ingest refused: invalid Twilio signature")
        }
      }
      const from = params["From"] ?? ""
      if (from === fromNumber()) return acceptedIngest(0)
      const ok = await dispatchPayload(ctx, opts, params)
      return acceptedIngest(ok ? 1 : 0)
    },
  }
}

// ---------------------------------------------------------------------------
// whatsapp-bridge (Hermes plugins/platforms/whatsapp/adapter.py)
// Hermes delegates to an external Node Baileys bridge: the adapter
// spawns `node <bridge.js> --port <p> --session <dir>` (:1097) and
// talks HTTP to http://127.0.0.1:{bridge_port} (default 3000, :686-689),
// Bearer-authenticated by the per-session .bridge-token (:494-495).
// Inbound: GET /messages poll (:1388) returning bridge records
// {chatId,senderId,messageId,body,isGroup,...} (:1590-1610). Send:
// POST /send {chatId,message,replyTo?} -> {messageId} (:1240-1264).
// Chat info: GET /chat/{jid} (:1369). Missing node/bridge refuses by
// binary name; nothing here fakes a bridge.
// ---------------------------------------------------------------------------

export function createWhatsappBridgeTransport(deps: HermesPlatformTransportDeps = {}): HermesIngestTransport {
  const ctx = makeCtx("whatsapp", deps)
  const runner: HermesCommandRunnerDep = deps.commandRunner ?? createHermesSpeechCommandRunner()
  const bridgePort = ctx.cfgNum("bridgePort", "WHATSAPP_BRIDGE_PORT", 3000) ?? 3000
  const baseUrl = (): string => ((deps.baseUrl ?? "") !== "" ? (deps.baseUrl as string) : `http://127.0.0.1:${bridgePort}`).replace(/\/$/, "")
  const bridgeToken = (): string => ctx.secret() !== "" ? ctx.secret() : ctx.cfgStr("bridgeToken", "WHATSAPP_BRIDGE_TOKEN")
  const pollIntervalMs = ctx.cfgNum("pollIntervalMs", undefined, 1000) ?? 1000
  let opts: GatewayTransportConnectOptions | null = null
  let stopped = true

  const headers = (): Record<string, string> => {
    const token = bridgeToken()
    return token !== "" ? { Authorization: `Bearer ${token}` } : {}
  }
  const jidOf = (chatId: string): string => {
    if (chatId.includes("@")) return chatId
    const digits = chatId.replace(/\D/g, "")
    return digits !== "" ? `${digits}@s.whatsapp.net` : chatId
  }
  const shapeInbound = (raw: unknown): Record<string, unknown> | null => {
    const msg = rec(raw)
    const event = strOf(msg["event"])
    if (event === "session_health" || event === "delivery_status") return null
    const chatId = strOf(msg["chatId"])
    const messageId = strOf(msg["messageId"]) || strOf(msg["id"])
    if (chatId === "" || messageId === "") return null
    return {
      key: { id: messageId, remoteJid: chatId },
      message: { conversation: strOf(msg["body"] ?? msg["text"]) },
    }
  }

  const health = async (): Promise<boolean> => {
    const res: HermesHttpResponse = await ctx.fetcher({ url: `${baseUrl()}/health`, method: "GET", headers: headers() }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
    return res.status >= 200 && res.status < 300
  }

  return {
    transportName: "transport:whatsapp-bridge",
    async connect(options) {
      opts = options
      let ready = await health()
      if (!ready) {
        const script = ctx.cfgStr("bridgeScript", "WHATSAPP_BRIDGE_SCRIPT")
        if (script === "") {
          options.reportFailure({ error: "whatsapp transport refused: Baileys bridge not reachable at WHATSAPP_BRIDGE_URL and no bridge script configured (WHATSAPP_BRIDGE_SCRIPT); the bridge is an external node process (bridge.js)" })
          return false
        }
        const nodeBin = ctx.cfgStr("nodeBin", "WHATSAPP_NODE_BIN", "node")
        const sessionPath = ctx.cfgStr("sessionPath", "WHATSAPP_SESSION_PATH", "whatsapp-session")
        const spawnEnv: Record<string, string> = {
          PATH: process.env["PATH"] ?? "",
          ...(bridgeToken() !== "" ? { WHATSAPP_BRIDGE_TOKEN: bridgeToken() } : {}),
        }
        try {
          void runner.run([nodeBin, script, "--port", String(bridgePort), "--session", sessionPath], { env: spawnEnv }).catch(() => undefined)
        } catch {
          options.reportFailure({ error: `whatsapp transport refused: node binary not found (${nodeBin}); the Baileys bridge is an external node process` })
          return false
        }
        const attempts = ctx.cfgNum("readyAttempts", undefined, 30) ?? 30
        for (let i = 0; i < attempts && !ready; i += 1) {
          await ctx.sleep(ctx.cfgNum("readyPollMs", undefined, 500) ?? 500)
          ready = await health()
        }
        if (!ready) {
          options.reportFailure({ error: "whatsapp transport refused: Baileys bridge (node bridge.js) did not become ready on the configured port" })
          return false
        }
      }
      stopped = false
      const loop = async (): Promise<void> => {
        while (!stopped) {
          try {
            const res: HermesHttpResponse = await ctx.fetcher({ url: `${baseUrl()}/messages`, method: "GET", headers: headers() }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
            if (res.status >= 200 && res.status < 300) {
              for (const raw of listOf(res.json)) {
                const shaped = shapeInbound(raw)
                if (shaped !== null) await dispatchPayload(ctx, options, shaped).catch(() => false)
                if (stopped) return
              }
            } else if (!stopped) {
              options.reportFailure({ error: `whatsapp bridge poll failed (HTTP ${res.status})`, retryAfterSeconds: 5 })
            }
          } catch {
            if (!stopped) options.reportFailure({ error: "whatsapp bridge poll transport error (network)", retryAfterSeconds: 5 })
          }
          if (!stopped) await ctx.sleep(pollIntervalMs)
        }
      }
      void loop().catch(() => undefined)
      return true
    },
    async disconnect() {
      stopped = true
      opts = null
    },
    async send(outbound) {
      const body: Record<string, unknown> = { chatId: jidOf(outbound.chatId), message: outbound.text }
      if (outbound.replyToMessageId !== undefined && outbound.replyToMessageId !== "") body["replyTo"] = outbound.replyToMessageId
      const res: HermesHttpResponse = await ctx.fetcher({
        url: `${baseUrl()}/send`,
        method: "POST",
        headers: { ...headers(), "Content-Type": "application/json" },
        body,
      }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
      if (res.status < 200 || res.status >= 300) return deliveryFailure("whatsapp bridge send", res.status)
      const messageId = strOf(rec(res.json)["messageId"])
      return { ok: true, ...(messageId !== "" ? { messageId } : {}) }
    },
    async getChatInfo(chatId) {
      const res: HermesHttpResponse = await ctx.fetcher({
        url: `${baseUrl()}/chat/${encodeURIComponent(jidOf(chatId))}`,
        method: "GET",
        headers: headers(),
      }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
      if (res.status < 200 || res.status >= 300) return { name: chatId, type: "dm", chatId }
      const data = rec(res.json)
      return {
        name: strOf(data["name"]) || chatId,
        type: data["isGroup"] === true ? "group" : "dm",
        chatId,
      }
    },
    async ingest(payload) {
      if (opts === null) return refusedIngest("whatsapp ingest refused: transport not connected")
      const shaped = shapeInbound(payload)
      if (shaped === null) return acceptedIngest(0)
      const ok = await dispatchPayload(ctx, opts, shaped)
      return acceptedIngest(ok ? 1 : 0)
    },
  }
}

// ---------------------------------------------------------------------------
// whatsapp-cloud-graph (Hermes plugins/platforms/whatsapp_cloud/adapter.py)
// Meta Graph API: POST https://graph.facebook.com/{v20.0}/
// {phone_number_id}/messages Bearer WHATSAPP_CLOUD_ACCESS_TOKEN
// (:64,170,233-238,354-356), envelope
// {messaging_product:"whatsapp",to,type:"text",text:{body}} (:378).
// Inbound webhook verifies X-Hub-Signature-256 =
// sha256=<HMAC-SHA256(app_secret, raw body)> (:752-770,782) and the
// GET subscription handshake echoes hub.challenge iff
// hub.mode=subscribe and hub.verify_token matches (:737-749).
// No chat-info endpoint exists (:549-551).
// ---------------------------------------------------------------------------

export interface WhatsappCloudTransport extends HermesIngestTransport {
  verifyWebhookHandshake(query: Record<string, string>): string | null
}

export function createWhatsappCloudTransport(deps: HermesPlatformTransportDeps = {}): WhatsappCloudTransport {
  const ctx = makeCtx("whatsapp_cloud", { ...deps, envName: deps.envName ?? "WHATSAPP_CLOUD_ACCESS_TOKEN" })
  const phoneNumberId = (): string => ctx.cfgStr("phoneNumberId", "WHATSAPP_CLOUD_PHONE_NUMBER_ID")
  const graphBase = (): string => ((deps.baseUrl ?? "") !== "" ? (deps.baseUrl as string) : "https://graph.facebook.com").replace(/\/$/, "")
  const apiVersion = (): string => ctx.cfgStr("apiVersion", "WHATSAPP_CLOUD_API_VERSION", "v20.0") || "v20.0"
  const appSecret = (): string => ctx.cfgStr("appSecret", "WHATSAPP_CLOUD_APP_SECRET")
  const verifyToken = (): string => ctx.cfgStr("verifyToken", "WHATSAPP_CLOUD_VERIFY_TOKEN")
  let opts: GatewayTransportConnectOptions | null = null

  return {
    transportName: "transport:whatsapp-cloud-graph",
    verifyWebhookHandshake(query) {
      const expected = verifyToken()
      if (expected === "") return null
      if (query["hub.mode"] !== "subscribe") return null
      if (!timingSafeStringEqual(query["hub.verify_token"] ?? "", expected)) return null
      const challenge = query["hub.challenge"] ?? ""
      return challenge !== "" ? challenge : null
    },
    async connect(options) {
      opts = options
      if (phoneNumberId() === "" || ctx.secret() === "") {
        options.reportFailure({ error: "whatsapp cloud transport refused: WHATSAPP_CLOUD_PHONE_NUMBER_ID and WHATSAPP_CLOUD_ACCESS_TOKEN are required" })
        return false
      }
      return true
    },
    async disconnect() {
      opts = null
    },
    async send(outbound) {
      if (phoneNumberId() === "" || ctx.secret() === "") {
        return { ok: false, errorKind: "unknown", error: "whatsapp cloud send refused: WHATSAPP_CLOUD_PHONE_NUMBER_ID/WHATSAPP_CLOUD_ACCESS_TOKEN not configured" }
      }
      const body: Record<string, unknown> = {
        messaging_product: "whatsapp",
        to: outbound.chatId,
        type: "text",
        text: { body: outbound.text },
      }
      if (outbound.replyToMessageId !== undefined && outbound.replyToMessageId !== "") {
        body["context"] = { message_id: outbound.replyToMessageId }
      }
      const res: HermesHttpResponse = await ctx.fetcher({
        url: `${graphBase()}/${apiVersion()}/${phoneNumberId()}/messages`,
        method: "POST",
        headers: { Authorization: `Bearer ${ctx.secret()}`, "Content-Type": "application/json" },
        body,
      }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
      if (res.status < 200 || res.status >= 300) return deliveryFailure("whatsapp cloud send", res.status)
      const messages = listOf(rec(res.json)["messages"])
      const id = strOf(rec(messages[0])["id"])
      return { ok: true, ...(id !== "" ? { messageId: id } : {}) }
    },
    async getChatInfo(chatId) {
      return { name: chatId, type: "dm", chatId }
    },
    async ingest(payload, ingestOpts) {
      if (opts === null) return refusedIngest("whatsapp cloud ingest refused: transport not connected")
      const secret = appSecret()
      if (secret !== "") {
        const rawBody = ingestOpts?.rawBody
        if (rawBody === undefined) {
          return refusedIngest("whatsapp cloud ingest refused: raw body required for X-Hub-Signature-256 verification")
        }
        const rawBytes = typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody
        const expected = `sha256=${createHmac("sha256", secret).update(rawBytes).digest("hex")}`
        const presented = headerOf(ingestOpts?.headers, "x-hub-signature-256")
        if (presented === "" || !timingSafeStringEqual(presented, expected)) {
          return refusedIngest("whatsapp cloud ingest refused: invalid X-Hub-Signature-256")
        }
      }
      let parsed: unknown = payload
      if (typeof payload === "string") {
        try {
          parsed = JSON.parse(payload) as unknown
        } catch {
          return refusedIngest("whatsapp cloud ingest refused: invalid JSON payload")
        }
      }
      const root = rec(parsed)
      const entries = listOf(root["entry"])
      let dispatched = 0
      if (entries.length === 0) {
        if (await dispatchPayload(ctx, opts, parsed)) dispatched += 1
        return acceptedIngest(dispatched)
      }
      for (const rawEntry of entries) {
        const entry = rec(rawEntry)
        for (const rawChange of listOf(entry["changes"])) {
          const value = rec(rec(rawChange)["value"])
          const messages = listOf(value["messages"])
          for (const message of messages) {
            const wrapped = { entry: [{ changes: [{ value: { messages: [message] } }] }] }
            if (await dispatchPayload(ctx, opts, wrapped)) dispatched += 1
          }
        }
      }
      return acceptedIngest(dispatched)
    },
  }
}

// ---------------------------------------------------------------------------
// Registry: factories keyed by short transport name (the
// "transport:<name>" prefix used by hermes-platforms defs is accepted
// and stripped by createHermesPlatformTransport).
// ---------------------------------------------------------------------------

export type HermesPlatformTransportFactory = (deps?: HermesPlatformTransportDeps) => HermesIngestTransport

export const HERMES_PLATFORM_TRANSPORT_FACTORIES: Record<string, HermesPlatformTransportFactory> = {
  "a2a-http": createA2aTransport,
  "bluebubbles-rest": createBlueBubblesTransport,
  "buzz-cli": createBuzzTransport,
  "discord-gateway": createDiscordTransport,
  "email-smtp": createEmailTransport,
  "google-chat-rest": createGoogleChatTransport,
  "irc-socket": createIrcTransport,
  "line-webhook": createLineTransport,
  "matrix-mautrix": createMatrixTransport,
  "mattermost-rest": createMattermostTransport,
  "ntfy-http": createNtfyTransport,
  "photon-sidecar": createPhotonTransport,
  "raft-wake": createRaftTransport,
  "signal-cli": createSignalTransport,
  "simplex-ws": createSimplexTransport,
  "slack-socket-mode": createSlackTransport,
  "teams-botframework": createTeamsTransport,
  "twilio-rest": createTwilioTransport,
  "whatsapp-bridge": createWhatsappBridgeTransport,
  "whatsapp-cloud-graph": createWhatsappCloudTransport as HermesPlatformTransportFactory,
}

export const HERMES_PLATFORM_TRANSPORT_NAMES: readonly string[] = Object.keys(HERMES_PLATFORM_TRANSPORT_FACTORIES)

export function createHermesPlatformTransport(name: string, deps: HermesPlatformTransportDeps = {}): HermesIngestTransport {
  const short = name.startsWith("transport:") ? name.slice("transport:".length) : name
  const factory = HERMES_PLATFORM_TRANSPORT_FACTORIES[short]
  if (factory === undefined) {
    throw new Error(
      `hermes platform transport refused: unknown transport '${name}'; known transports: ${HERMES_PLATFORM_TRANSPORT_NAMES.join(", ")} (transport:telegram-poll lives in kernel/local-runners.ts)`,
    )
  }
  return factory(deps)
}


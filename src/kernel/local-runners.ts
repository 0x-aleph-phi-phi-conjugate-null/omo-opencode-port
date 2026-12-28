// Default local dep implementations wired by the lead at composition time
// (src/index.ts allMicroFeatures): global-fetch HTTP fetcher, argv-only
// subprocess runners (terminal + speech command), and the delegation child
// runner over the host session client. These are the ONLY spawn/fetch
// boundaries for Hermes features: every Hermes microlith receives them as
// injected deps, so feature code itself never spawns or fetches directly.
// shell is always false; env arrives pre-scrubbed from the W4 env builder.

import { spawn } from "node:child_process"
import type { HermesHttpFetcher, HermesHttpResponse } from "../features/hermes-image-gen.ts"
import type { HermesTerminalRunner, HermesTerminalRunnerHandle } from "../features/hermes-terminal-backends.ts"
import type { HermesSpeechCommandRunner } from "../features/hermes-speech.ts"
import type { HermesDelegateChildRunner } from "../features/hermes-delegation.ts"
import type { HermesMcpStdioRunner } from "../features/hermes-mcp-client.ts"

const DEFAULT_FETCH_TIMEOUT_MS = 30_000

/** Real fetcher over global fetch. Body objects JSON-encode; strings pass through. */
export function createHermesHttpFetcher(opts: { timeoutMs?: number } = {}): HermesHttpFetcher {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
  return async (req): Promise<HermesHttpResponse> => {
    const init: RequestInit = {
      method: req.method,
      headers: req.headers,
      signal: AbortSignal.timeout(timeoutMs),
    }
    if (req.body !== undefined && req.method !== "GET" && req.method !== "HEAD") {
      init.body = typeof req.body === "string" ? req.body : JSON.stringify(req.body)
    }
    const res = await fetch(req.url, init)
    const headers: Record<string, string> = {}
    res.headers.forEach((value, key) => {
      headers[key] = value
    })
    const bytes = new Uint8Array(await res.arrayBuffer())
    const text = new TextDecoder().decode(bytes)
    let json: unknown
    if (text !== "") {
      try {
        json = JSON.parse(text) as unknown
      } catch {
        json = undefined
      }
    }
    return { status: res.status, json, text, headers, bytes }
  }
}

interface SpawnCapture {
  exitCode: number
  stdout: string
  stderr: string
}

function spawnCapture(
  argv: readonly string[],
  opts: { env: Record<string, string>; cwd?: string; input?: string; timeoutMs?: number },
): Promise<SpawnCapture> {
  return new Promise((resolve, reject) => {
    const [command, ...args] = argv as [string, ...string[]]
    const child = spawn(command, args, {
      shell: false,
      env: opts.env,
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      stdio: ["pipe", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    let settled = false
    const timer =
      opts.timeoutMs !== undefined && opts.timeoutMs > 0
        ? setTimeout(() => {
            if (!settled) {
              settled = true
              child.kill("SIGKILL")
              reject(new Error(`hermes local runner: command timed out after ${opts.timeoutMs}ms: ${command}`))
            }
          }, opts.timeoutMs)
        : undefined
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk
    })
    child.on("error", (err) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      reject(err)
    })
    child.on("close", (code) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      resolve({ exitCode: code ?? -1, stdout, stderr })
    })
    if (opts.input !== undefined) child.stdin.write(opts.input)
    child.stdin.end()
  })
}

/** Terminal runner: long-lived handle over a spawned argv process (local/docker/ssh backends build the argv). */
export function createHermesTerminalRunner(): HermesTerminalRunner {
  return {
    spawn(argv, opts) {
      const [command, ...args] = argv as [string, ...string[]]
      const child = spawn(command, args, {
        shell: false,
        env: opts.env,
        ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
        stdio: ["pipe", "pipe", "pipe"],
      })
      // A child that exits before a late write must not crash the host on EPIPE.
      child.stdin.on("error", () => undefined)
      let stdout = ""
      let stderr = ""
      let exitCode: number | null = null
      child.stdout.setEncoding("utf8")
      child.stderr.setEncoding("utf8")
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk
      })
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk
      })
      const closed = new Promise<number>((resolve) => {
        child.on("close", (code) => {
          exitCode = code ?? -1
          resolve(exitCode)
        })
        child.on("error", () => {
          if (exitCode === null) exitCode = -1
          resolve(exitCode)
        })
      })
      if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
        const timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs)
        timer.unref?.()
        void closed.then(() => clearTimeout(timer))
      }
      const handle: HermesTerminalRunnerHandle = {
        pid: child.pid ?? -1,
        read: async () => {
          await closed
          return { stdout, stderr, exitCode }
        },
        write: (data) => {
          child.stdin.write(data)
        },
        kill: (signal) => {
          child.kill((signal as NodeJS.Signals | undefined) ?? "SIGTERM")
        },
        wait: async () => ({ exitCode: await closed }),
      }
      return handle
    },
  }
}

/** Speech command runner: one-shot argv capture for edge-tts / piper / whisper-style binaries. */
export function createHermesSpeechCommandRunner(): HermesSpeechCommandRunner {
  return {
    run: async (argv, opts) => spawnCapture(argv, { env: opts.env, input: opts.input }),
  }
}

function recordOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function textOfPromptResult(result: unknown): string {
  const root = recordOf(result)
  const parts = Array.isArray(root["parts"]) ? root["parts"] : Array.isArray(recordOf(root["data"])["parts"]) ? (recordOf(root["data"])["parts"] as unknown[]) : []
  const texts: string[] = []
  for (const part of parts) {
    const rec = recordOf(part)
    if (typeof rec["text"] === "string") texts.push(rec["text"])
  }
  if (texts.length > 0) return texts.join("\n")
  if (typeof root["content"] === "string") return root["content"]
  if (typeof root["text"] === "string") return root["text"]
  return ""
}

/**
 * Delegation child runner over the PromptGate child-prompt sanctioned
 * route: the gate creates a fresh child session and prompts it. Never
 * injection into a live parent session (that stays PromptGate.inject).
 */
export interface HermesChildPromptGate {
  createAndPromptChild?(input: {
    title?: string
    metadata?: Record<string, unknown>
    text: string
    signal?: AbortSignal
    /** Optional pinned model; rides into the child session create + prompt bodies. */
    model?: { providerID?: string; modelID: string }
  }): Promise<unknown>
}

export function createHermesDelegateChildRunner(gate: HermesChildPromptGate): HermesDelegateChildRunner {
  return async (input) => {
    if (typeof gate.createAndPromptChild !== "function") {
      return {
        status: "error",
        error: "hermes_delegation_host_create_missing: host PromptGate child prompt is unavailable; delegate_task cannot spawn a child in this runtime",
      }
    }
    try {
      const promptText = input.context ? `${input.goal}\n\n${input.context}` : input.goal
      const result = await gate.createAndPromptChild({
        title: `hermes-delegate:${input.role}`,
        metadata: { hermesDelegationId: input.delegationId, parentSessionId: input.parentSessionId },
        text: promptText,
        signal: input.signal,
      })
      if (input.isCancelled()) return { status: "interrupted", error: "delegate child cancelled" }
      const output = textOfPromptResult(result)
      return { status: "completed", output, summary: output !== "" ? output : undefined, exitReason: "completed" }
    } catch (err) {
      return { status: "error", error: err instanceof Error ? err.message : String(err) }
    }
  }
}

/** MCP stdio runner: line-buffered JSON-RPC over a spawned argv process. */
export function createHermesMcpStdioRunner(): HermesMcpStdioRunner {
  return {
    async spawn(argv, opts) {
      const [command, ...args] = argv as [string, ...string[]]
      const child = spawn(command, args, {
        shell: false,
        env: opts.env,
        ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
        stdio: ["pipe", "pipe", "pipe"],
      })
      const buffered: string[] = []
      const waiters: Array<(line: string) => void> = []
      let partial = ""
      child.stdout.setEncoding("utf8")
      child.stdout.on("data", (chunk: string) => {
        partial += chunk
        let idx = partial.indexOf("\n")
        while (idx >= 0) {
          const line = partial.slice(0, idx).trim()
          partial = partial.slice(idx + 1)
          if (line !== "") {
            const waiter = waiters.shift()
            if (waiter) waiter(line)
            else buffered.push(line)
          }
          idx = partial.indexOf("\n")
        }
      })
      return {
        pid: child.pid ?? -1,
        send: (line) => {
          child.stdin.write(`${line}\n`)
        },
        nextLine: async () => {
          const ready = buffered.shift()
          if (ready !== undefined) return ready
          return new Promise<string>((resolve) => {
            waiters.push(resolve)
          })
        },
        close: () => {
          child.stdin.end()
          child.kill("SIGTERM")
        },
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Default dep implementations for remaining Hermes seams (dogfood wiring):
// telegram poll transport, image/video loaders, ffmpeg frame sampler,
// child-session turn runners (gateway + cron), cron script + monitor deps.
// ---------------------------------------------------------------------------

import { readFile } from "node:fs/promises"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join as pathJoin } from "node:path"
import type {
  GatewayDeliveryResult,
  GatewayTransport,
  NormalizedInbound,
  NormalizedOutbound,
} from "../features/hermes-gateway-core.ts"
import type { GatewayTurnRunner } from "../features/hermes-gateway-pipeline.ts"
import type {
  HermesCronScriptRunner,
  HermesCronTurnRunner,
} from "../features/hermes-cron-engine.ts"
import type { HermesImageLoader } from "../features/hermes-vision-analyze.ts"
import type {
  HermesFrameSampler,
  HermesVideoLoader,
} from "../features/hermes-video-analyze.ts"

export function extractHermesChildText(result: unknown): string {
  return textOfPromptResult(result)
}

/** Gateway turn runner over the PromptGate child prompt. */
export function createHermesGatewayTurnRunner(gate: HermesChildPromptGate): GatewayTurnRunner {
  return async (input) => {
    if (typeof gate.createAndPromptChild !== "function") {
      return { text: "", failed: true }
    }
    const prompt = input.event.text.trim() !== "" ? input.event.text : "(empty message)"
    const result = await gate.createAndPromptChild({
      title: `hermes-gateway:${input.event.platform}`,
      metadata: { sessionKey: input.sessionKey },
      text: prompt,
      signal: input.signal,
    })
    return { text: extractHermesChildText(result) }
  }
}

/** Cron turn runner over the PromptGate child prompt. */
export function createHermesCronTurnRunner(gate: HermesChildPromptGate): HermesCronTurnRunner {
  return async (input) => {
    if (typeof gate.createAndPromptChild !== "function") {
      return { status: "error", error: "hermes_cron_turn_runner_missing: host PromptGate child prompt unavailable" }
    }
    try {
      const provider = typeof input.job.provider === "string" && input.job.provider !== "" ? input.job.provider : undefined
      const modelID = typeof input.job.model === "string" && input.job.model !== "" ? input.job.model : undefined
      const result = await gate.createAndPromptChild({
        title: `hermes-cron:${input.job.name}`,
        metadata: { cronJobId: input.job.id, executionId: input.executionId },
        text: input.prompt,
        signal: input.signal,
        ...(modelID !== undefined ? { model: { ...(provider !== undefined ? { providerID: provider } : {}), modelID } } : {}),
      })
      if (input.isCancelled()) return { status: "error", error: "cron turn cancelled" }
      const output = extractHermesChildText(result)
      return { status: "completed", output, summary: output }
    } catch (err) {
      return { status: "error", error: err instanceof Error ? err.message : String(err) }
    }
  }
}

/** Cron script runner: executes the job script FILE via sh argv (no -c string). */
export function createHermesCronScriptRunner(runner: HermesSpeechCommandRunner): HermesCronScriptRunner {
  return async (input) => {
    const res = await runner.run(["sh", input.script], {
      env: { PATH: process.env["PATH"] ?? "" },
      ...(input.workdir !== null ? {} : {}),
    })
    return { stdout: res.stdout, exitCode: res.exitCode, ...(res.exitCode !== 0 ? { error: res.stderr.slice(0, 500) } : {}) }
  }
}

/** Cron monitor source fetcher over the HTTP fetcher dep. */
export function createHermesCronMonitorFetcher(fetcher: HermesHttpFetcher) {
  return async (input: { job: unknown; source: string }): Promise<string> => {
    const res = await fetcher({ url: input.source, method: "GET", headers: { Accept: "text/plain, application/json" } })
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`cron monitor source HTTP ${res.status}`)
    }
    return res.text ?? (res.json !== undefined ? JSON.stringify(res.json) : "")
  }
}

function sniffImageMime(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png"
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg"
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "image/gif"
  if (bytes.length >= 12 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp"
  return undefined
}

const MAX_LOCAL_IMAGE_BYTES = 20 * 1024 * 1024

/** Default local image loader: fs read with magic-byte mime sniff. */
export function createHermesDefaultImageLoader(): HermesImageLoader {
  return async (path) => {
    const bytes = new Uint8Array(await readFile(path))
    if (bytes.length > MAX_LOCAL_IMAGE_BYTES) throw new Error(`hermes vision loader refused: image exceeds ${MAX_LOCAL_IMAGE_BYTES} bytes`)
    return { bytes, mimeType: sniffImageMime(bytes) }
  }
}

/** Default local video loader: fs read whole file (bounded by caller job size). */
export function createHermesDefaultVideoLoader(): HermesVideoLoader {
  return async (path) => {
    const bytes = new Uint8Array(await readFile(path))
    const lower = path.toLowerCase()
    const mimeType = lower.endsWith(".mp4") ? "video/mp4" : lower.endsWith(".webm") ? "video/webm" : lower.endsWith(".mov") ? "video/quicktime" : undefined
    return { bytes, ...(mimeType !== undefined ? { mimeType } : {}) }
  }
}

/** Default ffmpeg frame sampler: extracts one PNG per requested timestamp via argv spawn. */
export function createHermesFfmpegFrameSampler(runner: HermesSpeechCommandRunner): HermesFrameSampler {
  return async (input, timestamps) => {
    const dir = await mkdtemp(pathJoin(tmpdir(), "hermes-frames-"))
    try {
      let sourcePath = input.source
      if (input.kind === "data-url") {
        const comma = input.source.indexOf(",")
        if (comma < 0) throw new Error("hermes frame sampler refused: malformed data URL")
        const bytes = Buffer.from(input.source.slice(comma + 1), "base64")
        sourcePath = pathJoin(dir, "input.mp4")
        await writeFile(sourcePath, bytes)
      }
      const frames: { timestampSeconds: number; bytesBase64: string; mimeType: string }[] = []
      for (let i = 0; i < timestamps.length; i += 1) {
        const t = timestamps[i] ?? 0
        const out = pathJoin(dir, `frame-${i}.png`)
        const res = await runner.run(["ffmpeg", "-y", "-ss", String(t), "-i", sourcePath, "-frames:v", "1", out], { env: { PATH: process.env["PATH"] ?? "" } })
        if (res.exitCode !== 0) continue
        const bytes = new Uint8Array(await readFile(out))
        frames.push({ timestampSeconds: t, bytesBase64: Buffer.from(bytes).toString("base64"), mimeType: "image/png" })
      }
      return frames as never
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

export interface HermesTelegramPollDeps {
  token?: string
  envName?: string
  fetcher?: HermesHttpFetcher
  normalize: (payload: unknown) => NormalizedInbound | null
  render: (outbound: NormalizedOutbound) => Record<string, unknown>
  pollTimeoutSec?: number
  sleepMs?: (ms: number) => Promise<void>
}

/**
 * Telegram long-poll transport (transport:telegram-poll): getUpdates loop
 * dispatching normalized inbound events, sendMessage delivery. Token comes
 * from an explicit dep or the TELEGRAM_BOT_TOKEN env var (name only here);
 * error text never echoes the token or request URL.
 */
export function createHermesTelegramPollTransport(deps: HermesTelegramPollDeps): GatewayTransport {
  const fetcher = deps.fetcher ?? createHermesHttpFetcher({ timeoutMs: 40_000 })
  const sleep = deps.sleepMs ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  let stopped = true
  let offset = 0
  const tokenOf = (): string => {
    if (deps.token !== undefined && deps.token !== "") return deps.token
    return process.env[deps.envName ?? "TELEGRAM_BOT_TOKEN"] ?? ""
  }
  const api = async (method: string, body?: Record<string, unknown>): Promise<{ status: number; json: Record<string, unknown> }> => {
    const token = tokenOf()
    const res = await fetcher({
      url: `https://api.telegram.org/bot${token}/${method}`,
      method: body !== undefined ? "POST" : "GET",
      headers: { "Content-Type": "application/json" },
      ...(body !== undefined ? { body } : {}),
    }).catch(() => ({ status: 0, json: undefined, text: undefined, headers: undefined }))
    const json = res.json !== null && typeof res.json === "object" && !Array.isArray(res.json) ? (res.json as Record<string, unknown>) : {}
    return { status: res.status, json }
  }
  return {
    transportName: "transport:telegram-poll",
    async connect(options) {
      if (tokenOf() === "") {
        options.reportFailure({ error: "telegram transport refused: TELEGRAM_BOT_TOKEN is not set (env ref by name only)" })
        return false
      }
      stopped = false
      const loop = async (): Promise<void> => {
        while (!stopped) {
          try {
            const timeout = deps.pollTimeoutSec ?? 25
            const { status, json } = await api(`getUpdates?offset=${offset}&timeout=${timeout}`)
            if (status !== 200 || json["ok"] !== true) {
              options.reportFailure({ error: `telegram getUpdates failed (HTTP ${status})`, retryAfterSeconds: 5 })
              await sleep(5000)
              continue
            }
            const results = Array.isArray(json["result"]) ? json["result"] : []
            for (const raw of results) {
              const rec = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
              const uid = rec["update_id"]
              if (typeof uid === "number" && uid >= offset) offset = uid + 1
              const normalized = deps.normalize(raw)
              if (normalized !== null) await options.dispatch(normalized)
            }
          } catch {
            if (!stopped) {
              options.reportFailure({ error: "telegram poll transport error (network)", retryAfterSeconds: 5 })
              await sleep(5000)
            }
          }
        }
      }
      void loop()
      return true
    },
    async disconnect() {
      stopped = true
    },
    async send(outbound): Promise<GatewayDeliveryResult> {
      if (tokenOf() === "") return { ok: false, errorKind: "unknown", error: "telegram send refused: TELEGRAM_BOT_TOKEN is not set" }
      const body = deps.render(outbound)
      const { status, json } = await api("sendMessage", body)
      if (status === 200 && json["ok"] === true) {
        const result = json["result"] !== null && typeof json["result"] === "object" ? (json["result"] as Record<string, unknown>) : {}
        return { ok: true, ...(typeof result["message_id"] === "number" ? { messageId: String(result["message_id"]) } : {}) }
      }
      if (status === 403) return { ok: false, errorKind: "forbidden", error: "telegram send forbidden (bot blocked or removed)" }
      if (status === 404) return { ok: false, errorKind: "chat_not_found", error: "telegram chat not found" }
      if (status === 429) {
        const params = json["parameters"] !== null && typeof json["parameters"] === "object" ? (json["parameters"] as Record<string, unknown>) : {}
        const retry = typeof params["retry_after"] === "number" ? params["retry_after"] : 5
        return { ok: false, errorKind: "rate_limited", error: "telegram rate limited", retryAfterSeconds: retry }
      }
      return { ok: false, errorKind: "transient", error: `telegram send failed (HTTP ${status})`, retryAfterSeconds: 5 }
    },
    async getChatInfo(chatId) {
      if (tokenOf() === "") return null
      const { status, json } = await api(`getChat?chat_id=${encodeURIComponent(chatId)}`)
      if (status !== 200 || json["ok"] !== true) return null
      const result = json["result"] !== null && typeof json["result"] === "object" ? (json["result"] as Record<string, unknown>) : {}
      return {
        name: typeof result["title"] === "string" ? result["title"] : typeof result["first_name"] === "string" ? result["first_name"] : chatId,
        type: typeof result["type"] === "string" ? result["type"] : "unknown",
        chatId,
      }
    },
  }
}

// ---------------------------------------------------------------------------
// MCP OAuth dep (HermesMcpOAuthDep): config-driven authorization-code +
// PKCE flow over the hermes-auth-callback grant store.
// Flow: authorize(server) returns Bearer headers from the in-memory
// cache while the token is valid. With no cached token it exchanges a
// consumed loopback grant (delivered via handleGrant, which the daemon
// callback route feeds from HermesAuthGrantStore.consume) at the
// configured token endpoint and caches + persists the result behind a
// token-store ref. With neither, it begins a grant (S256 pair +
// server-side pending state in the grant store) and THROWS naming the
// exact authorization URL the host must open: the MCP client call site
// (hermes-mcp-client.ts httpRequest) awaits authorize() inside its try
// block and classifies a thrown "oauth" error as mcp_oauth_required,
// so no token is ever faked and the refusal surfaces by server name.
// ---------------------------------------------------------------------------

import type { HermesMcpOAuthDep } from "../features/hermes-mcp-client.ts"
import { createHermesPkcePair } from "../features/hermes-auth-flows.ts"
import type { HermesAuthGrantStore } from "../daemon/hermes-auth-callback.ts"

export interface HermesMcpOAuthServerConfig {
  authorizationUrl: string
  tokenUrl: string
  clientId: string
  scopes?: readonly string[]
  redirectPath?: string
  redirectUri?: string
  clientSecret?: string
}

export interface HermesMcpOAuthTokenStoreDep {
  saveTokens: (input: {
    profileId: string
    tokens: { accessToken: string; refreshToken?: string; expiresIn?: number }
  }) => Promise<string> | string
}

export interface HermesMcpOAuthDepDeps {
  grantStore?: HermesAuthGrantStore
  fetcher?: HermesHttpFetcher
  configByServer: Record<string, HermesMcpOAuthServerConfig>
  tokenStore?: HermesMcpOAuthTokenStoreDep
  nowMs?: () => number
  random?: () => Uint8Array
}

export interface HermesMcpOAuthDepImpl extends HermesMcpOAuthDep {
  /** Begins a PKCE grant for one server; returns the URL the host must open. */
  begin(server: string): { authorizationUrl: string; state: string; expiresAtMs: number }
  /** Feeds one consumed loopback grant (daemon callback wiring calls this). */
  handleGrant(grant: { code: string; verifier: string; profileId: string }): void
}

const MCP_OAUTH_REFRESH_SKEW_MS = 60_000

export function createHermesMcpOAuthDep(deps: HermesMcpOAuthDepDeps): HermesMcpOAuthDepImpl {
  const fetcher = deps.fetcher ?? createHermesHttpFetcher()
  const now = deps.nowMs ?? Date.now
  const cache = new Map<string, { accessToken: string; expiresAtMs: number }>()
  const pending = new Map<string, { state: string; verifier: string }>()
  const queuedGrants = new Map<string, Array<{ code: string; verifier: string }>>()

  const configOf = (server: string): HermesMcpOAuthServerConfig => {
    const cfg = deps.configByServer[server]
    if (cfg === undefined) {
      throw new Error(
        `mcp_oauth_config_missing: MCP server '${server}' has no OAuth config (authorizationUrl/tokenUrl/clientId); refusing to invent endpoints`,
      )
    }
    return cfg
  }

  const redirectUriOf = (cfg: HermesMcpOAuthServerConfig): string =>
    cfg.redirectUri ?? `http://127.0.0.1:1455${cfg.redirectPath ?? "/hermes/auth/callback"}`

  const begin = (server: string): { authorizationUrl: string; state: string; expiresAtMs: number } => {
    const cfg = configOf(server)
    if (deps.grantStore === undefined) {
      throw new Error(
        `mcp_oauth_grant_store_missing: MCP server '${server}' OAuth begin requires the injected grant store dep 'hermes-auth-grant-store'`,
      )
    }
    const pair = createHermesPkcePair(deps.random)
    const begun = deps.grantStore.begin({
      flowId: "mcp-oauth",
      profileId: server,
      verifier: pair.verifier,
      redirectPath: cfg.redirectPath,
      state: pair.state,
    })
    pending.set(server, { state: begun.state, verifier: pair.verifier })
    const params = new URLSearchParams({
      response_type: "code",
      client_id: cfg.clientId,
      redirect_uri: redirectUriOf(cfg),
      state: begun.state,
      code_challenge: pair.challenge,
      code_challenge_method: "S256",
    })
    if (cfg.scopes !== undefined && cfg.scopes.length > 0) params.set("scope", cfg.scopes.join(" "))
    const sep = cfg.authorizationUrl.includes("?") ? "&" : "?"
    return { authorizationUrl: `${cfg.authorizationUrl}${sep}${params.toString()}`, state: begun.state, expiresAtMs: begun.expiresAtMs }
  }

  const exchangeQueued = async (
    server: string,
    cfg: HermesMcpOAuthServerConfig,
    grant: { code: string; verifier: string },
  ): Promise<{ headers: Record<string, string> }> => {
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code: grant.code,
      code_verifier: grant.verifier,
      client_id: cfg.clientId,
      redirect_uri: redirectUriOf(cfg),
    })
    const headers: Record<string, string> = {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    }
    if (cfg.clientSecret !== undefined && cfg.clientSecret !== "") {
      headers["Authorization"] = `Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`, "utf8").toString("base64")}`
    }
    const res = await fetcher({ url: cfg.tokenUrl, method: "POST", headers, body: form.toString() }).catch(() => undefined)
    if (res === undefined) {
      throw new Error(`mcp_oauth_exchange_failed: MCP server '${server}' token exchange transport failed (network)`)
    }
    const json: Record<string, unknown> =
      res.json !== null && typeof res.json === "object" && !Array.isArray(res.json) ? (res.json as Record<string, unknown>) : {}
    const accessToken = typeof json["access_token"] === "string" ? json["access_token"] : ""
    if (res.status < 200 || res.status >= 300 || accessToken === "") {
      throw new Error(`mcp_oauth_exchange_failed: MCP server '${server}' token exchange refused (HTTP ${res.status})`)
    }
    const expiresIn = typeof json["expires_in"] === "number" && Number.isFinite(json["expires_in"]) && (json["expires_in"] as number) > 0 ? (json["expires_in"] as number) : 3600
    const refreshToken = typeof json["refresh_token"] === "string" && json["refresh_token"] !== "" ? json["refresh_token"] : undefined
    cache.set(server, { accessToken, expiresAtMs: now() + expiresIn * 1000 })
    pending.delete(server)
    if (deps.tokenStore !== undefined) {
      // Persist behind the store ref only; the ref never enters headers or errors.
      await deps.tokenStore.saveTokens({
        profileId: server,
        tokens: { accessToken, ...(refreshToken !== undefined ? { refreshToken } : {}), expiresIn },
      })
    }
    return { headers: { Authorization: `Bearer ${accessToken}` } }
  }

  const impl: HermesMcpOAuthDepImpl = {
    begin,
    handleGrant(grant) {
      const queue = queuedGrants.get(grant.profileId) ?? []
      queue.push({ code: grant.code, verifier: grant.verifier })
      queuedGrants.set(grant.profileId, queue)
    },
    async authorize(server) {
      const cfg = configOf(server)
      const cached = cache.get(server)
      if (cached !== undefined && cached.expiresAtMs - now() > MCP_OAUTH_REFRESH_SKEW_MS) {
        return { headers: { Authorization: `Bearer ${cached.accessToken}` } }
      }
      const queue = queuedGrants.get(server) ?? []
      const grant = queue.shift()
      if (grant !== undefined) {
        return exchangeQueued(server, cfg, grant)
      }
      const begun = begin(server)
      throw new Error(
        `mcp_oauth_required: MCP server '${server}' needs browser authorization; open ${begun.authorizationUrl} and complete the loopback callback, then retry`,
      )
    },
  }
  return impl
}

// ---------------------------------------------------------------------------
// W12 init defaults: browser harness, python code kernel, kanban attachment
// fetcher, managed worker spawn/stop, ffmpeg vision cropper. All spawn/fetch
// boundaries live here in the kernel; features receive these as injected
// deps at init. argv-only spawn (shell:false); a missing host binary refuses
// by its exact name instead of being faked.
// ---------------------------------------------------------------------------

import { randomBytes } from "node:crypto"
import { mkdir } from "node:fs/promises"
import { createServer } from "node:net"
import { fileURLToPath } from "node:url"
import { createHttpCdpTransport, type CdpTransport } from "../features/browser-bridge.ts"
import { checkHermesExtractTarget } from "../features/hermes-web-search.ts"
import type {
  HermesCodeKernelRunner,
  HermesKernelCellReply,
  HermesKernelHandle,
} from "../features/hermes-execute-code.ts"
import type {
  HermesManagedWorkerSpawner,
  HermesManagedWorkerStopper,
} from "../features/hermes-managed-workers.ts"
import type { HermesRegionCropper } from "../features/hermes-vision-analyze.ts"

const realSleep = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms))

// --- Browser harness --------------------------------------------------------

export interface HermesBrowserSpawnHandle {
  pid: number
  kill(signal?: string): void
}

export type HermesBrowserSpawner = (
  argv: readonly string[],
  opts: { env: Record<string, string> },
) => Promise<HermesBrowserSpawnHandle> | HermesBrowserSpawnHandle

export interface HermesBrowserHarnessLaunch {
  endpoint: string
  webSocketDebuggerUrl: string
  port: number
  binary: string
  pid: number
}

export interface HermesBrowserHarnessRequest {
  code: string
  session: string
  timeoutS?: number
  cdpUrl?: string
}

export interface HermesBrowserHarness {
  (req: HermesBrowserHarnessRequest): Promise<unknown>
  launch(): Promise<HermesBrowserHarnessLaunch>
  close(): Promise<void>
  endpoint(): string | null
}

export interface HermesBrowserHarnessDeps {
  spawner?: HermesBrowserSpawner
  fetcher?: HermesHttpFetcher
  transport?: CdpTransport
  binaries?: readonly string[]
  sleepMs?: (ms: number) => Promise<void>
  maxPolls?: number
  pollIntervalMs?: number
  env?: Record<string, string>
  freePort?: () => Promise<number>
  userDataDir?: string
}

export const HERMES_BROWSER_HARNESS_BINARIES = ["chromium", "chromium-browser", "google-chrome"] as const

function defaultBrowserSpawner(argv: readonly string[], opts: { env: Record<string, string> }): Promise<HermesBrowserSpawnHandle> {
  return new Promise((resolve, reject) => {
    const [command, ...args] = argv as [string, ...string[]]
    const child = spawn(command, args, { shell: false, env: opts.env, detached: true, stdio: "ignore" })
    let settled = false
    child.once("error", (err) => {
      if (!settled) {
        settled = true
        reject(err)
      }
    })
    child.once("spawn", () => {
      if (settled) return
      settled = true
      child.unref()
      resolve({
        pid: child.pid ?? -1,
        kill: (signal) => {
          try {
            child.kill((signal as NodeJS.Signals | undefined) ?? "SIGTERM")
          } catch (err) {
            void (err instanceof Error ? err.message : String(err))
          }
        },
      })
    })
  })
}

function defaultFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address()
      const port = addr !== null && typeof addr === "object" ? addr.port : 0
      server.close(() => resolve(port))
    })
  })
}

/**
 * Local browser harness for browser_exec: launches a headless Chromium-family
 * binary on a free loopback debugging port with a throwaway profile dir,
 * polls /json/version (bounded) until the CDP endpoint answers, then runs
 * the requested JS over the browser-bridge CDP transport. A missing binary
 * refuses by exact name (`hermes_browser_binary_missing`, tried list).
 */
export function createHermesBrowserHarness(deps: HermesBrowserHarnessDeps = {}): HermesBrowserHarness {
  const spawner = deps.spawner ?? defaultBrowserSpawner
  const fetcher = deps.fetcher ?? createHermesHttpFetcher()
  const transport = deps.transport ?? createHttpCdpTransport()
  const sleep = deps.sleepMs ?? realSleep
  const maxPolls = deps.maxPolls ?? 50
  const pollIntervalMs = deps.pollIntervalMs ?? 200
  const binaries = deps.binaries ?? HERMES_BROWSER_HARNESS_BINARIES
  const env = deps.env ?? { PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin" }
  let launched: (HermesBrowserHarnessLaunch & { handle: HermesBrowserSpawnHandle; ownedDir: string | null }) | null = null
  let launchPromise: Promise<HermesBrowserHarnessLaunch> | null = null

  async function probeVersion(base: string): Promise<string | undefined> {
    let res: HermesHttpResponse
    try {
      res = await fetcher({ url: `${base.replace(/\/$/, "")}/json/version`, method: "GET", headers: {} })
    } catch {
      return undefined
    }
    if (res.status !== 200) return undefined
    const json = recordOf(res.json)
    return typeof json["webSocketDebuggerUrl"] === "string" && json["webSocketDebuggerUrl"] !== "" ? (json["webSocketDebuggerUrl"] as string) : undefined
  }

  async function doLaunch(): Promise<HermesBrowserHarnessLaunch> {
    const port = await (deps.freePort ?? defaultFreePort)()
    const ownedDir = deps.userDataDir === undefined ? await mkdtemp(pathJoin(tmpdir(), "hermes-browser-")) : null
    const userDataDir = deps.userDataDir ?? ownedDir!
    const failures: string[] = []
    for (const binary of binaries) {
      let handle: HermesBrowserSpawnHandle
      try {
        handle = await spawner([binary, "--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${userDataDir}`, "about:blank"], { env })
      } catch (err) {
        failures.push(`${binary} (${err instanceof Error ? err.message : String(err)})`)
        continue
      }
      const base = `http://127.0.0.1:${port}`
      for (let poll = 0; poll < maxPolls; poll += 1) {
        const wsUrl = await probeVersion(base)
        if (wsUrl !== undefined) {
          launched = { endpoint: base, webSocketDebuggerUrl: wsUrl, port, binary, pid: handle.pid, handle, ownedDir }
          return launched
        }
        if (poll < maxPolls - 1) await sleep(pollIntervalMs)
      }
      try {
        handle.kill("SIGKILL")
      } catch (err) {
        void (err instanceof Error ? err.message : String(err))
      }
      failures.push(`${binary} (spawned pid ${handle.pid} but /json/version never answered within ${maxPolls} polls)`)
    }
    if (ownedDir !== null) await rm(ownedDir, { recursive: true, force: true }).catch(() => undefined)
    throw new Error(
      `hermes_browser_binary_missing: no Chromium-family browser could launch (tried: ${binaries.join(", ")}); install one of those exact binaries or inject a harness spawner. Failures: ${failures.join("; ")}`,
    )
  }

  function launch(): Promise<HermesBrowserHarnessLaunch> {
    if (launched !== null) return Promise.resolve(launched)
    if (launchPromise === null) {
      launchPromise = doLaunch().catch((err) => {
        launchPromise = null
        throw err
      })
    }
    return launchPromise
  }

  async function resolveWsUrl(cdpUrl: string | undefined): Promise<string> {
    if (cdpUrl !== undefined && cdpUrl !== "") {
      if (cdpUrl.startsWith("ws://") || cdpUrl.startsWith("wss://")) return cdpUrl
      const wsUrl = await probeVersion(cdpUrl)
      if (wsUrl !== undefined) return wsUrl
      throw new Error(`hermes_browser_version_probe_failed: CDP endpoint '${cdpUrl}' did not answer /json/version`)
    }
    const up = await launch()
    return up.webSocketDebuggerUrl
  }

  async function exec(req: HermesBrowserHarnessRequest): Promise<unknown> {
    const wsUrl = await resolveWsUrl(req.cdpUrl)
    const session = await transport.connect(wsUrl)
    try {
      const sendPromise = session.send("Runtime.evaluate", { expression: req.code, returnByValue: true, awaitPromise: true })
      const raw =
        req.timeoutS !== undefined && req.timeoutS > 0
          ? await Promise.race([
              sendPromise,
              sleep(req.timeoutS * 1000).then(() => {
                throw new Error(`hermes_browser_exec_timeout: browser_exec exceeded ${req.timeoutS}s`)
              }),
            ])
          : await sendPromise
      const root = recordOf(raw)
      const result = recordOf(root["result"])
      if ("value" in result) return result["value"]
      return raw
    } finally {
      session.close()
    }
  }

  async function close(): Promise<void> {
    const current = launched
    launched = null
    launchPromise = null
    if (current !== null) {
      try {
        current.handle.kill("SIGTERM")
      } catch (err) {
        void (err instanceof Error ? err.message : String(err))
      }
      if (current.ownedDir !== null) await rm(current.ownedDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  const harnessFn = async (req: HermesBrowserHarnessRequest): Promise<unknown> => exec(req)
  return Object.assign(harnessFn, {
    launch,
    close,
    endpoint: (): string | null => launched?.endpoint ?? null,
  })
}

// --- Python code kernel (vendored runner, sentinel framing) ----------------

export interface HermesPythonKernelRunnerDeps {
  /** Explicit interpreter binary; wins over the argv[0] the feature passes. */
  pythonBin?: string
  scriptPath?: string
  sentinel?: string
  env?: Record<string, string>
}

export function defaultHermesKernelScriptPath(): string {
  return fileURLToPath(new URL("../../assets/hermes-kernel/code_kernel.py", import.meta.url))
}

function kernelReplyOf(payload: unknown, fallbackId: string, fallbackCwd: string): HermesKernelCellReply {
  const rec = recordOf(payload)
  const statusRaw = rec["status"]
  return {
    id: typeof rec["id"] === "string" && rec["id"] !== "" ? (rec["id"] as string) : fallbackId,
    status: statusRaw === "error" || statusRaw === "exit" ? statusRaw : "ok",
    stdout: typeof rec["stdout"] === "string" ? (rec["stdout"] as string) : "",
    stderr: typeof rec["stderr"] === "string" ? (rec["stderr"] as string) : "",
    traceback: typeof rec["traceback"] === "string" ? (rec["traceback"] as string) : "",
    execution_count: typeof rec["execution_count"] === "number" ? (rec["execution_count"] as number) : 0,
    cwd: typeof rec["cwd"] === "string" && rec["cwd"] !== "" ? (rec["cwd"] as string) : fallbackCwd,
    ...(rec["stdout_clipped"] === true ? { stdout_clipped: true } : {}),
    ...(rec["stderr_clipped"] === true ? { stderr_clipped: true } : {}),
    ...(Array.isArray(rec["stale_modules"]) ? { stale_modules: (rec["stale_modules"] as unknown[]).filter((v): v is string => typeof v === "string") } : {}),
    ...(typeof rec["stdout_spill_path"] === "string" && rec["stdout_spill_path"] !== "" ? { stdout_spill_path: rec["stdout_spill_path"] as string } : {}),
  }
}

/**
 * Real python kernel runner over the vendored Hermes runner script:
 * spawns `python3 -u <script>` (argv-only, shell:false), speaks the
 * upstream sentinel framing, one serialized cell at a time. A missing
 * interpreter refuses by exact binary name; a cell timeout kills the
 * kernel (state loss is deliberate, the feature drops and respawns).
 */
export function createHermesPythonKernelRunner(deps: HermesPythonKernelRunnerDeps = {}): HermesCodeKernelRunner {
  const scriptPath = deps.scriptPath ?? defaultHermesKernelScriptPath()
  return {
    async spawn(argv, opts): Promise<HermesKernelHandle> {
      const pythonBin = deps.pythonBin ?? (typeof argv[0] === "string" && argv[0] !== "" ? argv[0] : undefined) ?? "python3"
      const sentinel = deps.sentinel ?? `@@HERMES-KERNEL-${randomBytes(16).toString("hex")}@@`
      if (opts.cwd !== undefined) {
        try {
          await mkdir(opts.cwd, { recursive: true })
        } catch (err) {
          void (err instanceof Error ? err.message : String(err))
        }
      }
      const env: Record<string, string> = {
        PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
        ...opts.env,
        ...(deps.env ?? {}),
        HERMES_KERNEL_SENTINEL: sentinel,
        PYTHONUNBUFFERED: "1",
      }
      const marker = Buffer.from(`\n${sentinel} `, "utf8")
      return new Promise<HermesKernelHandle>((resolveSpawn, rejectSpawn) => {
        const child = spawn(pythonBin, ["-u", scriptPath], {
          shell: false,
          env,
          ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
          stdio: ["pipe", "pipe", "pipe"],
        })
        let settled = false
        let exited = false
        let exitCode = -1
        let buffer = Buffer.alloc(0)
        let rawStdout = ""
        let stderrTail = ""
        const queued: unknown[] = []
        let waiter: {
          id: string
          resolve: (reply: HermesKernelCellReply) => void
          reject: (err: Error) => void
          timer: ReturnType<typeof setTimeout> | undefined
        } | null = null
        const closePromise = new Promise<{ exitCode: number }>((resolveClose) => {
          child.on("close", (code) => {
            exited = true
            exitCode = code ?? -1
            resolveClose({ exitCode })
          })
        })

        const deliver = (payload: unknown): void => {
          if (waiter === null) {
            queued.push(payload)
            return
          }
          const current = waiter
          waiter = null
          if (current.timer !== undefined) clearTimeout(current.timer)
          const reply = kernelReplyOf(payload, current.id, opts.cwd ?? "")
          reply.stdout = rawStdout + reply.stdout
          reply.stderr = reply.stderr + stderrTail
          rawStdout = ""
          stderrTail = ""
          current.resolve(reply)
        }

        const drainFrames = (): void => {
          for (;;) {
            const idx = buffer.indexOf(marker)
            if (idx < 0) {
              if (buffer.byteLength > 8192) {
                const keep = marker.byteLength
                rawStdout += buffer.subarray(0, buffer.byteLength - keep).toString("utf8")
                buffer = buffer.subarray(buffer.byteLength - keep)
              }
              return
            }
            if (idx > 0) rawStdout += buffer.subarray(0, idx).toString("utf8")
            const rest = buffer.subarray(idx + marker.byteLength)
            const nl = rest.indexOf(0x0a)
            if (nl < 0) {
              buffer = buffer.subarray(idx)
              return
            }
            const len = Number.parseInt(rest.subarray(0, nl).toString("utf8"), 10)
            if (!Number.isFinite(len) || len < 0) {
              rawStdout += marker.toString("utf8")
              buffer = rest
              continue
            }
            const bodyStart = nl + 1
            if (rest.byteLength < bodyStart + len) {
              buffer = buffer.subarray(idx)
              return
            }
            const body = rest.subarray(bodyStart, bodyStart + len)
            buffer = rest.subarray(bodyStart + len)
            try {
              deliver(JSON.parse(body.toString("utf8")) as unknown)
            } catch {
              deliver({ status: "error", stderr: "unparseable kernel frame" })
            }
          }
        }

        const failWaiter = (err: Error): void => {
          if (waiter === null) return
          const current = waiter
          waiter = null
          if (current.timer !== undefined) clearTimeout(current.timer)
          current.reject(err)
        }

        child.stdout.on("data", (chunk: Buffer) => {
          buffer = Buffer.concat([buffer, chunk])
          drainFrames()
        })
        child.stderr.on("data", (chunk: Buffer) => {
          stderrTail = (stderrTail + chunk.toString("utf8")).slice(-200_000)
        })
        child.stdin.on("error", (err) => {
          failWaiter(new Error(`hermes_code_kernel_stdin_failed: kernel stdin errored: ${err instanceof Error ? err.message : String(err)}`))
        })
        child.on("error", (err) => {
          const code = (err as { code?: unknown }).code
          const named =
            code === "ENOENT"
              ? new Error(`hermes_code_kernel_binary_missing: python binary '${pythonBin}' could not be spawned (ENOENT); install python3 or point sysExecutable/pythonBin at an existing interpreter`)
              : err instanceof Error
                ? err
                : new Error(String(err))
          if (!settled) {
            settled = true
            rejectSpawn(named)
            return
          }
          failWaiter(named)
        })
        child.on("close", () => {
          failWaiter(new Error(`hermes_code_kernel_exited: kernel process exited (code ${exitCode})${stderrTail !== "" ? `: ${stderrTail.slice(-300)}` : ""}`))
        })
        child.once("spawn", () => {
          if (settled) return
          settled = true
          const handle: HermesKernelHandle = {
            pid: child.pid ?? -1,
            send: async (request) => {
              if (exited) throw new Error(`hermes_code_kernel_exited: kernel already exited (code ${exitCode}); respawn required`)
              const ready = queued.shift()
              if (ready !== undefined) return kernelReplyOf(ready, request.id, opts.cwd ?? "")
              const replyPromise = new Promise<HermesKernelCellReply>((resolve, reject) => {
                const timer =
                  opts.timeoutMs > 0
                    ? setTimeout(() => {
                        try {
                          child.kill("SIGKILL")
                        } catch (err) {
                          void (err instanceof Error ? err.message : String(err))
                        }
                        failWaiter(new Error(`hermes_code_kernel_cell_timeout: cell '${request.id}' exceeded ${opts.timeoutMs}ms; kernel killed (state lost)`))
                      }, opts.timeoutMs)
                    : undefined
                timer?.unref?.()
                waiter = { id: request.id, resolve, reject, timer }
              })
              child.stdin.write(`${JSON.stringify({ id: request.id, code: request.code, ...(request.cwd !== undefined ? { cwd: request.cwd } : {}) })}\n`)
              return replyPromise
            },
            kill: (signal) => {
              try {
                child.kill((signal as NodeJS.Signals | undefined) ?? "SIGTERM")
              } catch (err) {
                void (err instanceof Error ? err.message : String(err))
              }
            },
            wait: async () => closePromise,
          }
          resolveSpawn(handle)
        })
      })
    },
  }
}

// --- Kanban attachment fetcher (SSRF floor over the web-search helper) -----

export interface HermesKanbanAttachmentFetcherDeps {
  fetcher?: HermesHttpFetcher
  allowLoopback?: boolean
  allowPrivate?: boolean
  maxBytes?: number
}

export type HermesKanbanAttachmentFetcher = (
  url: string,
) => Promise<{ content_base64: string; filename?: string; content_type?: string }>

/**
 * Default fetchKanbanAttachmentUrl dep: the shared SSRF floors from
 * hermes-web-search (secret-URL, then unconditional metadata, then
 * private/loopback unless explicitly allowed), then a bounded GET over
 * the kernel fetcher. Errors name only the host, never the full URL.
 */
export function createHermesKanbanAttachmentFetcher(deps: HermesKanbanAttachmentFetcherDeps = {}): HermesKanbanAttachmentFetcher {
  const fetcher = deps.fetcher ?? createHermesHttpFetcher()
  const maxBytes = deps.maxBytes ?? 25 * 1024 * 1024
  return async (url) => {
    const floor = checkHermesExtractTarget(url, { allowLoopback: deps.allowLoopback === true, allowPrivate: deps.allowPrivate === true })
    if (!floor.ok) throw new Error(`${floor.code}: ${floor.error}`)
    let host = ""
    let filename: string | undefined
    try {
      const parsed = new URL(url)
      host = parsed.hostname
      const last = parsed.pathname.split("/").filter((part) => part !== "").at(-1)
      if (last !== undefined) {
        try {
          filename = decodeURIComponent(last)
        } catch {
          filename = last
        }
      }
    } catch {
      filename = undefined
    }
    const res = await fetcher({ url, method: "GET", headers: { Accept: "*/*" } })
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`hermes_kanban_attachment_fetch_failed: HTTP ${res.status} from host '${host}'`)
    }
    const bytes = res.bytes ?? new TextEncoder().encode(res.text ?? "")
    if (bytes.byteLength > maxBytes) {
      throw new Error(`hermes_kanban_attachment_too_large: ${bytes.byteLength} bytes exceeds the ${maxBytes}-byte cap`)
    }
    const contentTypeRaw = res.headers?.["content-type"] ?? res.headers?.["Content-Type"]
    const contentType = contentTypeRaw !== undefined ? contentTypeRaw.split(";")[0]!.trim() : undefined
    return {
      content_base64: Buffer.from(bytes).toString("base64"),
      ...(filename !== undefined && filename !== "" ? { filename } : {}),
      ...(contentType !== undefined && contentType !== "" ? { content_type: contentType } : {}),
    }
  }
}

// --- Managed worker spawn/stop over the terminal runner --------------------

export interface HermesManagedWorkerDepsImpl {
  spawnManagedWorker: HermesManagedWorkerSpawner
  stopManagedWorker: HermesManagedWorkerStopper
}

/**
 * Default managed-worker deps: spawn each worker's argv through the
 * terminal runner (detached per the worker record), deliver the
 * bootstrap frame over stdin (never argv), and stop through the
 * in-process handle registry keyed by execution id. Foreign pids
 * (adopted workers) are signalled directly; an already-gone pid is a
 * successful stop, not an error to fake around.
 */
export function createHermesManagedWorkerDeps(runner: HermesTerminalRunner = createHermesTerminalRunner()): HermesManagedWorkerDepsImpl {
  const handles = new Map<string, HermesTerminalRunnerHandle>()
  return {
    async spawnManagedWorker(input) {
      const handle = await runner.spawn(input.argv, { env: { PATH: process.env["PATH"] ?? "" }, backend: "managed-worker" })
      handles.set(input.executionId, handle)
      try {
        void Promise.resolve(handle.write(`${JSON.stringify(input.bootstrap)}\n`)).catch(() => undefined)
      } catch (err) {
        void (err instanceof Error ? err.message : String(err))
      }
      return { pid: handle.pid, startedAtMs: Date.now() }
    },
    async stopManagedWorker(input) {
      const handle = handles.get(input.executionId)
      if (handle !== undefined) {
        handles.delete(input.executionId)
        try {
          handle.kill(input.signal)
        } catch (err) {
          void (err instanceof Error ? err.message : String(err))
        }
        return
      }
      try {
        process.kill(input.pid, input.signal as NodeJS.Signals)
      } catch (err) {
        const code = (err as { code?: unknown }).code
        if (code !== "ESRCH") void (err instanceof Error ? err.message : String(err))
      }
    },
  }
}

// --- Vision ffmpeg cropper ---------------------------------------------------

/**
 * Default pixel cropper for vision regions: writes the materialized
 * image to a temp file, crops via `ffmpeg -vf crop=w:h:x:y` (argv
 * only), reads the PNG back. A missing ffmpeg binary refuses by exact
 * name (`hermes_ffmpeg_binary_missing`).
 */
export function createHermesFfmpegCropper(runner: HermesSpeechCommandRunner = createHermesSpeechCommandRunner()): HermesRegionCropper {
  return async (input) => {
    const dir = await mkdtemp(pathJoin(tmpdir(), "hermes-crop-"))
    try {
      const ext = input.mimeType === "image/jpeg" ? "jpg" : input.mimeType === "image/gif" ? "gif" : input.mimeType === "image/webp" ? "webp" : "png"
      const inPath = pathJoin(dir, `input.${ext}`)
      const outPath = pathJoin(dir, "crop.png")
      await writeFile(inPath, input.bytes)
      const filter = `crop=${input.region.width}:${input.region.height}:${input.region.x}:${input.region.y}`
      let res: { exitCode: number; stdout: string; stderr: string }
      try {
        res = await runner.run(["ffmpeg", "-y", "-i", inPath, "-vf", filter, outPath], { env: { PATH: process.env["PATH"] ?? "" } })
      } catch (err) {
        throw new Error(
          `hermes_ffmpeg_binary_missing: ffmpeg could not be spawned (${err instanceof Error ? err.message : String(err)}); install ffmpeg to enable vision region crops`,
        )
      }
      if (res.exitCode !== 0) {
        throw new Error(`hermes_ffmpeg_crop_failed: ffmpeg exited ${res.exitCode}: ${res.stderr.slice(0, 300)}`)
      }
      const bytes = new Uint8Array(await readFile(outPath))
      return { bytes, mimeType: "image/png", width: input.region.width, height: input.region.height }
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

/** Default pyopen-wakeword engine: ffmpeg-convert audio to 16k wav, run the vendored detector via uv. */
export function createHermesPyOpenWakeEngine(runner: HermesSpeechCommandRunner = createHermesSpeechCommandRunner()) {
  return {
    async detects(audio: { mimeType?: string; path?: string; bytesBase64?: string }): Promise<boolean> {
      const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises")
      const { tmpdir } = await import("node:os")
      const dir = await mkdtemp(pathJoin(tmpdir(), "hermes-wake-"))
      try {
        let inputPath = audio.path
        if (inputPath === undefined || inputPath === "") {
          if (audio.bytesBase64 === undefined || audio.bytesBase64 === "") return false
          inputPath = pathJoin(dir, "input.bin")
          await writeFile(inputPath, Buffer.from(audio.bytesBase64, "base64"))
        }
        const wavPath = pathJoin(dir, "input.wav")
        const conv = await runner.run(["ffmpeg", "-y", "-i", inputPath, "-ar", "16000", "-ac", "1", "-f", "wav", wavPath], { env: { PATH: process.env["PATH"] ?? "" } })
        if (conv.exitCode !== 0) return false
        const script = new URL("../../assets/hermes-wake/pyopen_detect.py", import.meta.url)
        const res = await runner.run(["uv", "run", "--with", "openwakeword", "python3", script.pathname, wavPath], { env: { PATH: process.env["PATH"] ?? "" } })
        if (res.exitCode !== 0) throw new Error(`pyopen-wakeword detector failed: ${res.stderr.slice(0, 400)}`)
        void readFile
        return res.stdout.trim().endsWith("true")
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      }
    },
  }
}

/** Shared temp-file audio conversion for subprocess wake engines. */
async function withConvertedWav<T>(
  audio: { mimeType?: string; path?: string; bytesBase64?: string },
  runner: HermesSpeechCommandRunner,
  fn: (wavPath: string) => Promise<T>,
): Promise<T> {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const dir = await mkdtemp(pathJoin(tmpdir(), "hermes-wake-"))
  try {
    let inputPath = audio.path
    if (inputPath === undefined || inputPath === "") {
      if (audio.bytesBase64 === undefined || audio.bytesBase64 === "") return null as T
      inputPath = pathJoin(dir, "input.bin")
      await writeFile(inputPath, Buffer.from(audio.bytesBase64, "base64"))
    }
    const wavPath = pathJoin(dir, "input.wav")
    const conv = await runner.run(["ffmpeg", "-y", "-i", inputPath, "-ar", "16000", "-ac", "1", "-f", "wav", wavPath], { env: { PATH: process.env["PATH"] ?? "" } })
    if (conv.exitCode !== 0) return false as T
    return await fn(wavPath)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/** Default sherpa-onnx wake engine via uv-run vendored detector script. */
export function createHermesSherpaWakeEngine(runner: HermesSpeechCommandRunner = createHermesSpeechCommandRunner()) {
  return {
    async detects(audio: { mimeType?: string; path?: string; bytesBase64?: string }): Promise<boolean> {
      return withConvertedWav(audio, runner, async (wavPath) => {
        const script = new URL("../../assets/hermes-wake/sherpa_detect.py", import.meta.url)
        const res = await runner.run(["uv", "run", "--with", "sherpa-onnx", "python3", script.pathname, wavPath], { env: { PATH: process.env["PATH"] ?? "" } })
        if (res.exitCode !== 0) throw new Error(`sherpa-onnx wake detector failed: ${res.stderr.slice(0, 400)}`)
        return res.stdout.trim().endsWith("true")
      })
    },
  }
}

/** Default Porcupine wake engine via uv-run vendored detector; requires PICOVOICE_ACCESS_KEY env. */
export function createHermesPorcupineWakeEngine(runner: HermesSpeechCommandRunner = createHermesSpeechCommandRunner()) {
  return {
    async detects(audio: { mimeType?: string; path?: string; bytesBase64?: string }): Promise<boolean> {
      const accessKey = process.env["PICOVOICE_ACCESS_KEY"] ?? ""
      if (accessKey === "") {
        throw new Error("porcupine wake engine refused: PICOVOICE_ACCESS_KEY env ref is not configured (set the env var; the value never enters argv/logs)")
      }
      return withConvertedWav(audio, runner, async (wavPath) => {
        const script = new URL("../../assets/hermes-wake/porcupine_detect.py", import.meta.url)
        const res = await runner.run(["uv", "run", "--with", "pvporcupine", "python3", script.pathname, wavPath], { env: { PATH: process.env["PATH"] ?? "", PICOVOICE_ACCESS_KEY: accessKey } })
        if (res.exitCode !== 0) throw new Error(`porcupine wake detector failed: ${res.stderr.slice(0, 400)}`)
        return res.stdout.trim().endsWith("true")
      })
    },
  }
}

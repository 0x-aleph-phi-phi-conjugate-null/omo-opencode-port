// LIVE-CLOSURE wave proof: every Hermes platform transport exercised
// against LOCAL stub servers (Bun.serve HTTP/WebSocket, Bun.listen
// TCP) implementing the platform wire protocol per its Hermes plugin.
// No live accounts, no external network: runtime refusal is proven by
// exact env-name/binary-name text only, and a token sentinel must
// never appear in any result, error, or failure report.
import { afterEach, describe, expect, test } from "bun:test"
import { createHmac, generateKeyPairSync, sign as cryptoSign } from "node:crypto"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  HERMES_PLATFORM_TRANSPORT_FACTORIES,
  HERMES_PLATFORM_TRANSPORT_NAMES,
  createA2aTransport,
  createBlueBubblesTransport,
  createBuzzTransport,
  createDiscordTransport,
  createEmailTransport,
  createGoogleChatTransport,
  createIrcTransport,
  createLineTransport,
  createMatrixTransport,
  createMattermostTransport,
  createNtfyTransport,
  createPhotonTransport,
  createRaftTransport,
  createSignalTransport,
  createSimplexTransport,
  createSlackTransport,
  createTeamsTransport,
  createTwilioTransport,
  createWhatsappBridgeTransport,
  createWhatsappCloudTransport,
  createHermesPlatformTransport,
  type HermesIngestTransport,
} from "../src/kernel/platform-transports.ts"
import { createHermesMcpOAuthDep, createHermesSpeechCommandRunner } from "../src/kernel/local-runners.ts"
import { HERMES_AUTH_ENDPOINTS } from "../src/kernel/hermes-auth-endpoints.ts"
import { HERMES_AUTH_FLOWS } from "../src/features/hermes-auth-flows.ts"
import { createFetchTransport } from "../src/cli/hermes-auth-transport.ts"
import { createHermesAuthGrantStore } from "../src/daemon/hermes-auth-callback.ts"
import type { NormalizedInbound } from "../src/features/hermes-gateway-core.ts"

const SENTINEL = "SENTINEL-TOKEN-9f8e7d6c5b4a"

function expectNoSentinel(value: unknown): void {
  expect(JSON.stringify(value)).not.toContain(SENTINEL)
}

function pacedSleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, Math.min(Math.max(ms, 0), 25)))
}

const noSleep = async (): Promise<void> => undefined

class EventBag {
  readonly events: NormalizedInbound[] = []
  private waiters: Array<{ pred: (e: NormalizedInbound) => boolean; resolve: (e: NormalizedInbound) => void }> = []
  dispatch = (event: NormalizedInbound): void => {
    this.events.push(event)
    this.waiters = this.waiters.filter((w) => {
      if (w.pred(event)) {
        w.resolve(event)
        return false
      }
      return true
    })
  }
  next(pred: (e: NormalizedInbound) => boolean = () => true): Promise<NormalizedInbound> {
    const found = this.events.find(pred)
    if (found !== undefined) return Promise.resolve(found)
    return new Promise<NormalizedInbound>((resolve) => {
      this.waiters.push({ pred, resolve })
    })
  }
}

function connectOpts(bag: EventBag, failures: string[]): { dispatch: typeof bag.dispatch; reportFailure: (f: { error: string }) => void; isReconnect: boolean } {
  return {
    dispatch: bag.dispatch,
    reportFailure: (f) => {
      failures.push(f.error)
    },
    isReconnect: false,
  }
}

interface CapturedRequest {
  method: string
  path: string
  headers: Record<string, string>
  body: string
}

interface HttpStub {
  url: string
  port: number
  requests: CapturedRequest[]
  stop: () => void
}

async function startHttpStub(
  handler: (req: CapturedRequest) => Response | Promise<Response>,
  opts: { websocket?: { open?: (send: (text: string) => void) => void; onMessage?: (text: string, send: (text: string) => void) => void } } = {},
): Promise<HttpStub> {
  const requests: CapturedRequest[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(req, bunServer) {
      const url = new URL(req.url)
      if (opts.websocket !== undefined && bunServer.upgrade(req)) return undefined
      const body = await req.text()
      const headers: Record<string, string> = {}
      req.headers.forEach((value, key) => {
        headers[key] = value
      })
      const captured: CapturedRequest = { method: req.method, path: url.pathname + url.search, headers, body }
      requests.push(captured)
      return handler({
        ...captured,
        path: url.pathname,
        headers,
        body,
      })
    },
    websocket: {
      open(ws) {
        const send = (text: string): void => {
          ws.send(text)
        }
        opts.websocket?.open?.(send)
      },
      message(ws, message) {
        const send = (text: string): void => {
          ws.send(text)
        }
        opts.websocket?.onMessage?.(String(message), send)
      },
    },
  })
  return {
    url: `http://127.0.0.1:${server.port}`,
    port: server.port ?? 0,
    requests,
    stop: () => {
      server.stop(true)
    },
  }
}

function jsonResponse(value: unknown, status = 200): Response {
  return Response.json(value, { status })
}

function streamResponse(lines: string[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder()
      for (const line of lines) controller.enqueue(encoder.encode(line))
    },
  })
  return new Response(stream, { headers: { "Content-Type": "text/event-stream" } })
}

interface TcpStub {
  port: number
  received: string[]
  stop: () => void
}

function startTcpStub(handlers: {
  onOpen?: (send: (text: string) => void) => void
  onLine: (line: string, send: (text: string) => void) => void
}): TcpStub {
  const received: string[] = []
  const buffers = new Map<unknown, string>()
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        buffers.set(socket, "")
        handlers.onOpen?.((text) => {
          socket.write(text)
        })
      },
      data(socket, data) {
        const text = (buffers.get(socket) ?? "") + new TextDecoder().decode(data)
        const parts = text.split("\n")
        buffers.set(socket, parts.pop() ?? "")
        for (const part of parts) {
          const line = part.replace(/\r$/, "")
          received.push(line)
          handlers.onLine(line, (out) => {
            socket.write(out)
          })
        }
      },
      close(socket) {
        buffers.delete(socket)
      },
      error() {
        return undefined
      },
    },
  })
  return {
    port: server.port ?? 0,
    received,
    stop: () => {
      server.stop(true)
    },
  }
}

function clearEnv(names: string[]): () => void {
  const saved = new Map<string, string | undefined>()
  for (const name of names) {
    saved.set(name, process.env[name])
    delete process.env[name]
  }
  return () => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

afterEach(() => {
  // Per-test cleanups run through their own finally blocks; this hook
  // only documents that no stub may outlive its test file run.
})

describe("hermes live transports: registry", () => {
  test("#given the 20 remaining transport names #when factories are listed #then telegram-poll is absent (it lives in local-runners) and prefixed names resolve", () => {
    expect([...HERMES_PLATFORM_TRANSPORT_NAMES].sort()).toEqual(
      [
        "a2a-http", "bluebubbles-rest", "buzz-cli", "discord-gateway", "email-smtp", "google-chat-rest",
        "irc-socket", "line-webhook", "matrix-mautrix", "mattermost-rest", "ntfy-http", "photon-sidecar",
        "raft-wake", "signal-cli", "simplex-ws", "slack-socket-mode", "teams-botframework", "twilio-rest",
        "whatsapp-bridge", "whatsapp-cloud-graph",
      ].sort(),
    )
    const transport = createHermesPlatformTransport("transport:discord-gateway", { token: "x" })
    expect(transport.transportName).toBe("transport:discord-gateway")
    expect(createHermesPlatformTransport("ntfy-http", {}).transportName).toBe("transport:ntfy-http")
    expect(() => createHermesPlatformTransport("transport:telegram-poll", {})).toThrow("telegram-poll")
    expect(HERMES_PLATFORM_TRANSPORT_FACTORIES["signal-cli"]).toBe(createSignalTransport)
  })
})

describe("hermes live transports: a2a-http (JSON-RPC peer stub)", () => {
  test("#given stub Agent Card + SendMessage #when connect/send/getChatInfo/ingest #then card probed, message/send posted with bearer, inbound dispatched only with bearer", async () => {
    const stub = await startHttpStub((req) => {
      if (req.path.endsWith("/.well-known/agent-card.json")) return jsonResponse({ name: "Peer Agent", url: "http://peer" })
      if (req.path === "/") return jsonResponse({ jsonrpc: "2.0", id: "1", result: { message: { messageId: "peer-msg-1", role: "agent", parts: [{ kind: "text", text: "pong" }] } } })
      return jsonResponse({ error: "nope" }, 404)
    })
    try {
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createA2aTransport({ token: SENTINEL, baseUrl: `${stub.url}/rpc` })
      // peerUrlOf strips to baseUrl; card lives at base root in this stub via path suffix check above.
      const peerTransport = createA2aTransport({ token: SENTINEL, config: { peerUrl: stub.url } })
      expect(await peerTransport.connect(connectOpts(bag, failures))).toBe(true)
      const delivery = await peerTransport.send({ platform: "a2a", chatId: "ctx-1", text: "ping peer" })
      expect(delivery.ok).toBe(true)
      expect(delivery.messageId).toBe("peer-msg-1")
      const rpcReq = stub.requests.find((r) => r.method === "POST")
      expect(rpcReq?.headers["authorization"]).toBe(`Bearer ${SENTINEL}`)
      const sentBody = JSON.parse(rpcReq?.body ?? "{}") as Record<string, unknown>
      expect(sentBody["method"]).toBe("message/send")
      expect(JSON.stringify(sentBody["params"])).toContain("ping peer")
      const info = await peerTransport.getChatInfo("ctx-1")
      expect(info?.name).toBe("Peer Agent")
      const refused = await peerTransport.ingest({ message: { messageId: "in-1", contextId: "ctx-9", role: "user", parts: [{ kind: "text", text: "bad auth" }] } })
      expect(refused).toMatchObject({ accepted: false, dispatched: 0 })
      const accepted = await peerTransport.ingest(
        { message: { messageId: "in-2", contextId: "ctx-9", role: "user", parts: [{ kind: "text", text: "hello a2a" }] } },
        { headers: { authorization: `Bearer ${SENTINEL}` } },
      )
      expect(accepted).toMatchObject({ accepted: true, dispatched: 1 })
      const event = await bag.next()
      expect(event.text).toBe("hello a2a")
      expectNoSentinel([delivery, failures, refused])
      void transport
      await peerTransport.disconnect()
    } finally {
      stub.stop()
    }
  })
})

describe("hermes live transports: bluebubbles-rest (REST + webhook stub)", () => {
  test("#given stub BlueBubbles server #when connect registers webhook, send resolves GUID, ingest verifies HMAC callback token #then wire shapes match the plugin", async () => {
    const stub = await startHttpStub((req) => {
      if (req.path === "/api/v1/ping") return jsonResponse({ status: 200, data: {} })
      if (req.path === "/api/v1/server/info") return jsonResponse({ status: 200, data: { private_api: false } })
      if (req.path === "/api/v1/webhook" && req.method === "POST") return jsonResponse({ status: 200, data: {} })
      if (req.path === "/api/v1/chat/query") return jsonResponse({ status: 200, data: [{ chatIdentifier: "+15551234", guid: "chat-guid-1" }] })
      if (req.path === "/api/v1/message/text") return jsonResponse({ status: 200, data: { guid: "out-guid-1" } })
      if (req.path.startsWith("/api/v1/chat/")) return jsonResponse({ status: 200, data: { displayName: "Alice Chat", chatIdentifier: "+15551234" } })
      return jsonResponse({ status: 404 }, 404)
    })
    try {
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createBlueBubblesTransport({ token: SENTINEL, baseUrl: stub.url, config: { webhookUrl: "http://127.0.0.1:9999/bluebubbles-webhook" } })
      expect(await transport.connect(connectOpts(bag, failures))).toBe(true)
      const webhookReq = stub.requests.find((r) => r.path.startsWith("/api/v1/webhook"))
      expect(webhookReq).toBeDefined()
      const webhookBody = JSON.parse(webhookReq?.body ?? "{}") as Record<string, unknown>
      const expectedToken = createHmac("sha256", SENTINEL).update("bluebubbles-webhook").digest("hex")
      expect(String(webhookBody["url"])).toContain(`password=${expectedToken}`)
      expect(String(webhookBody["url"])).not.toContain(SENTINEL)
      expect(webhookBody["events"]).toEqual(["new-message", "updated-message"])

      const delivery = await transport.send({ platform: "bluebubbles", chatId: "+15551234", text: "hello imessage" })
      expect(delivery.ok).toBe(true)
      expect(delivery.messageId).toBe("out-guid-1")
      const textReq = stub.requests.find((r) => r.path.startsWith("/api/v1/message/text"))
      const textBody = JSON.parse(textReq?.body ?? "{}") as Record<string, unknown>
      expect(textBody["chatGuid"]).toBe("chat-guid-1")
      expect(textBody["message"]).toBe("hello imessage")
      expect(String(textBody["tempGuid"])).toStartWith("temp-")

      const info = await transport.getChatInfo("+15551234")
      expect(info?.name).toBe("Alice Chat")

      const payload = { type: "new-message", data: { guid: "in-1", text: "hello bluebubbles", isFromMe: false, sender: { address: "+15551234" }, chat: { guid: "chat-guid-1" } } }
      const bad = await transport.ingest(payload, { query: { password: "wrong" } })
      expect(bad).toMatchObject({ accepted: false, dispatched: 0 })
      const good = await transport.ingest(payload, { query: { password: expectedToken } })
      expect(good).toMatchObject({ accepted: true, dispatched: 1 })
      const event = await bag.next()
      expect(event.text).toBe("hello bluebubbles")
      expectNoSentinel([delivery, failures, bad, good])
      await transport.disconnect()
    } finally {
      stub.stop()
    }
  })

  test("#given no server/password #when connect #then refuses by exact env names", async () => {
    const restore = clearEnv(["BLUEBUBBLES_SERVER_URL", "BLUEBUBBLES_PASSWORD"])
    try {
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createBlueBubblesTransport({})
      expect(await transport.connect(connectOpts(bag, failures))).toBe(false)
      expect(failures.join("\n")).toContain("BLUEBUBBLES_SERVER_URL")
      expect(failures.join("\n")).toContain("BLUEBUBBLES_PASSWORD")
    } finally {
      restore()
    }
  })
})

describe("hermes live transports: buzz-cli (fake CLI script subprocess)", () => {
  test("#given a real /bin/sh buzz script recording argv #when connect polls and sends #then users/channels/messages argv match the plugin and stdin carries the text", async () => {
    const dir = tempDir("hermes-buzz-")
    const logPath = join(dir, "argv.log")
    const scriptPath = join(dir, "buzz")
    writeFileSync(
      scriptPath,
      [
        "#!/bin/sh",
        `echo "$@" >> ${logPath}`,
        `case "$1 $2" in`,
        `  "users get") echo '[{"pubkey":"abc123pubkey","display_name":"Hermes"}]' ;;`,
        `  "channels list") echo '[{"channel_id":"chan1","name":"general"}]' ;;`,
        `  "messages get") echo '[{"id":"evt1","channel_id":"chan1","pubkey":"def456pubkey","body":"hello buzz"}]' ;;`,
        `  "messages send") cat > /dev/null; echo '{"accepted":true,"event_id":"evt-send-1"}' ;;`,
        `  *) echo '{}' ;;`,
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    )
    chmodSync(scriptPath, 0o755)
    try {
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createBuzzTransport({
        token: SENTINEL,
        commandRunner: createHermesSpeechCommandRunner(),
        sleepMs: pacedSleep,
        config: { cliPath: scriptPath, relayUrl: "https://relay.example.test", pollIntervalMs: 15 },
      })
      expect(await transport.connect(connectOpts(bag, failures))).toBe(true)
      const event = await bag.next((e) => e.text === "hello buzz")
      expect(event.chatId).toBe("chan1")
      const delivery = await transport.send({ platform: "buzz", chatId: "chan1", text: "hello channel" })
      expect(delivery.ok).toBe(true)
      expect(delivery.messageId).toBe("evt-send-1")
      const info = await transport.getChatInfo("chan1")
      expect(info?.name).toBe("general")
      const argvLog = readFileSync(logPath, "utf8")
      expect(argvLog).toContain("users get")
      expect(argvLog).toContain("channels list")
      expect(argvLog).toContain("messages get --channel chan1 --limit 50")
      expect(argvLog).toContain("messages send --channel chan1 --content -")
      expect(argvLog).not.toContain(SENTINEL)
      expectNoSentinel([delivery, failures])
      await transport.disconnect()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("#given missing buzz binary #when connect #then refuses naming buzz (cli_missing)", async () => {
    const bag = new EventBag()
    const failures: string[] = []
    const transport = createBuzzTransport({
      token: SENTINEL,
      commandRunner: createHermesSpeechCommandRunner(),
      sleepMs: noSleep,
      config: { cliPath: "/nonexistent/hermes-buzz-missing", relayUrl: "https://relay.example.test" },
    })
    expect(await transport.connect(connectOpts(bag, failures))).toBe(false)
    expect(failures.join("\n")).toContain("buzz CLI binary not found")
    expectNoSentinel(failures)
  })
})

describe("hermes live transports: discord-gateway (WebSocket + REST stub)", () => {
  test("#given stub gateway hello/READY/MESSAGE_CREATE #when connect #then identify shape asserted, inbound dispatched, REST send round-trips", async () => {
    let identify: Record<string, unknown> = {}
    const identifySeen = (async (): Promise<Record<string, unknown>> => identify)()
    void identifySeen
    const stub = await startHttpStub(
      (req) => {
        if (req.method === "POST" && req.path.startsWith("/channels/") && req.path.endsWith("/messages")) return jsonResponse({ id: "rest-1" })
        if (req.method === "GET" && req.path.startsWith("/channels/")) return jsonResponse({ id: "200", name: "general", type: 0 })
        return jsonResponse({}, 404)
      },
      {
        websocket: {
          open(send) {
            send(JSON.stringify({ op: 10, d: { heartbeat_interval: 45000 } }))
          },
          onMessage(text, send) {
            let frame: Record<string, unknown> = {}
            try {
              frame = JSON.parse(text) as Record<string, unknown>
            } catch {
              return
            }
            if (frame["op"] === 2) {
              identify = frame
              send(JSON.stringify({ op: 0, s: 1, t: "READY", d: { session_id: "sess-1", resume_gateway_url: "ws://127.0.0.1/unused", user: { id: "bot-1" } } }))
              send(
                JSON.stringify({
                  op: 0,
                  s: 2,
                  t: "MESSAGE_CREATE",
                  d: { id: "100", channel_id: "200", content: "hello discord", author: { id: "300", username: "alice" } },
                }),
              )
            }
          },
        },
      },
    )
    try {
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createDiscordTransport({
        token: SENTINEL,
        baseUrl: stub.url,
        config: { gatewayUrl: `ws://127.0.0.1:${stub.port}` },
      })
      expect(await transport.connect(connectOpts(bag, failures))).toBe(true)
      const event = await bag.next((e) => e.text === "hello discord")
      expect(event.chatId).toBe("200")
      expect(event.userId).toBe("300")
      const d = (identify["d"] ?? {}) as Record<string, unknown>
      expect(d["token"]).toBe(`Bot ${SENTINEL}`)
      expect(typeof d["intents"]).toBe("number")
      expect(((d["intents"] as number) & (1 << 15)) !== 0).toBe(true)
      expect(((d["intents"] as number) & (1 << 12)) !== 0).toBe(true)
      const delivery = await transport.send({ platform: "discord", chatId: "200", threadId: "200", text: "pong discord" })
      expect(delivery.ok).toBe(true)
      expect(delivery.messageId).toBe("rest-1")
      const restReq = stub.requests.find((r) => r.path.endsWith("/messages"))
      expect(restReq?.headers["authorization"]).toBe(`Bot ${SENTINEL}`)
      expect(JSON.parse(restReq?.body ?? "{}")["content"]).toBe("pong discord")
      const info = await transport.getChatInfo("200")
      expect(info?.name).toBe("general")
      expectNoSentinel([delivery, failures])
      await transport.disconnect()
    } finally {
      stub.stop()
    }
  })

  test("#given no token #when connect #then refuses naming DISCORD_BOT_TOKEN", async () => {
    const restore = clearEnv(["DISCORD_BOT_TOKEN", "DISCORD_GATEWAY_URL"])
    try {
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createDiscordTransport({})
      expect(await transport.connect(connectOpts(bag, failures))).toBe(false)
      expect(failures.join("\n")).toContain("DISCORD_BOT_TOKEN")
    } finally {
      restore()
    }
  })
})

describe("hermes live transports: slack-socket-mode (socket open + WS envelope stub)", () => {
  test("#given stub apps.connections.open + envelope #when connect #then ack returned, inbound dispatched, chat.postMessage round-trips", async () => {
    let wsPort = 0
    const acks: string[] = []
    const stub = await startHttpStub(
      (req) => {
        if (req.path === "/api/apps.connections.open") return jsonResponse({ ok: true, url: `ws://127.0.0.1:${wsPort}/socket` })
        if (req.path === "/api/chat.postMessage") return jsonResponse({ ok: true, ts: "1700.001" })
        if (req.path === "/api/conversations.info") return jsonResponse({ ok: true, channel: { name: "general", is_im: false } })
        return jsonResponse({ ok: false, error: "unknown" }, 404)
      },
      {
        websocket: {
          open(send) {
            send(JSON.stringify({ type: "hello", num_connections: 1, debug_info: { host: "stub" } }))
            send(
              JSON.stringify({
                envelope_id: "env-1",
                type: "events_api",
                payload: { event_id: "Ev1", type: "event_callback", event: { type: "message", ts: "99.1", channel: "C1", user: "U1", text: "hello slack", channel_type: "channel" } },
              }),
            )
          },
          onMessage(text) {
            acks.push(text)
          },
        },
      },
    )
    wsPort = stub.port
    try {
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createSlackTransport({
        token: SENTINEL,
        baseUrl: `${stub.url}/api`,
        config: { appToken: "xapp-test-token", socketOpenUrl: `${stub.url}/api/apps.connections.open` },
      })
      expect(await transport.connect(connectOpts(bag, failures))).toBe(true)
      const event = await bag.next((e) => e.text === "hello slack")
      expect(event.chatId).toBe("C1")
      for (let i = 0; i < 50 && !acks.join("\n").includes('"envelope_id":"env-1"'); i += 1) await pacedSleep(10)
      expect(acks.join("\n")).toContain('"envelope_id":"env-1"')
      const openReq = stub.requests.find((r) => r.path === "/api/apps.connections.open")
      expect(openReq?.headers["authorization"]).toBe("Bearer xapp-test-token")
      const delivery = await transport.send({ platform: "slack", chatId: "C1", text: "pong slack" })
      expect(delivery.ok).toBe(true)
      expect(delivery.messageId).toBe("1700.001")
      const postReq = stub.requests.find((r) => r.path === "/api/chat.postMessage")
      expect(postReq?.headers["authorization"]).toBe(`Bearer ${SENTINEL}`)
      expect(JSON.parse(postReq?.body ?? "{}")["channel"]).toBe("C1")
      const info = await transport.getChatInfo("C1")
      expect(info?.name).toBe("general")
      expectNoSentinel([delivery, failures])
      await transport.disconnect()
    } finally {
      stub.stop()
    }
  })

  test("#given bot token only #when connect #then refuses naming SLACK_APP_TOKEN", async () => {
    const restore = clearEnv(["SLACK_APP_TOKEN"])
    try {
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createSlackTransport({ token: SENTINEL })
      expect(await transport.connect(connectOpts(bag, failures))).toBe(false)
      expect(failures.join("\n")).toContain("SLACK_APP_TOKEN")
      expectNoSentinel(failures)
    } finally {
      restore()
    }
  })
})

describe("hermes live transports: mattermost-rest (REST + WS stub)", () => {
  test("#given stub users/me + websocket challenge #when connect #then challenge asserted, posted event dispatched, posts round-trip", async () => {
    let challengeToken = ""
    const stub = await startHttpStub(
      (req) => {
        if (req.path === "/api/v4/users/me") return jsonResponse({ id: "bot-1", username: "hermes" })
        if (req.path === "/api/v4/posts") return jsonResponse({ id: "post-1" })
        if (req.path === "/api/v4/channels/ch1") return jsonResponse({ id: "ch1", display_name: "Town Square", type: "O" })
        return jsonResponse({}, 404)
      },
      {
        websocket: {
          onMessage(text, send) {
            let frame: Record<string, unknown> = {}
            try {
              frame = JSON.parse(text) as Record<string, unknown>
            } catch {
              return
            }
            if (frame["action"] === "authentication_challenge") {
              challengeToken = String((frame["data"] as Record<string, unknown>)?.["token"] ?? "")
              send(
                JSON.stringify({
                  event: "posted",
                  data: {
                    post: JSON.stringify({ id: "p9", channel_id: "ch1", user_id: "u9", message: "hello mattermost", root_id: "" }),
                  },
                }),
              )
            }
          },
        },
      },
    )
    try {
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createMattermostTransport({ token: SENTINEL, baseUrl: stub.url })
      expect(await transport.connect(connectOpts(bag, failures))).toBe(true)
      const event = await bag.next((e) => e.text === "hello mattermost")
      expect(event.chatId).toBe("ch1")
      expect(challengeToken).toBe(SENTINEL)
      const delivery = await transport.send({ platform: "mattermost", chatId: "ch1", text: "pong mm" })
      expect(delivery.ok).toBe(true)
      expect(delivery.messageId).toBe("post-1")
      const postReq = stub.requests.find((r) => r.path === "/api/v4/posts")
      expect(postReq?.headers["authorization"]).toBe(`Bearer ${SENTINEL}`)
      const postBody = JSON.parse(postReq?.body ?? "{}") as Record<string, unknown>
      expect(postBody["channel_id"]).toBe("ch1")
      expect(postBody["props"]).toEqual({ disable_mentions: true })
      const info = await transport.getChatInfo("ch1")
      expect(info?.name).toBe("Town Square")
      expect(info?.type).toBe("channel")
      expectNoSentinel([delivery, failures])
      await transport.disconnect()
    } finally {
      stub.stop()
    }
  })
})

describe("hermes live transports: irc-socket (TCP stub)", () => {
  test("#given stub IRC server #when connect #then PASS/NICK/USER/JOIN observed, PING answered, addressed PRIVMSG dispatched, send captured", async () => {
    const stub = startTcpStub({
      onOpen(send) {
        send(":stubirc 001 hermes-bot :Welcome to the stub network\r\n")
      },
      onLine(line, send) {
        if (line === "USER hermes-bot 0 * :Hermes Agent") {
          send("PING :stub-1\r\n")
          send(":alice!alice@host PRIVMSG #hermes :hermes-bot: hello irc\r\n")
        }
      },
    })
    try {
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createIrcTransport({
        token: SENTINEL,
        sleepMs: noSleep,
        config: { server: "127.0.0.1", port: stub.port, nickname: "hermes-bot", channel: "#hermes", useTls: false },
      })
      expect(await transport.connect(connectOpts(bag, failures))).toBe(true)
      const event = await bag.next((e) => e.text === "hello irc")
      expect(event.chatId).toBe("#hermes")
      expect(event.userId).toBe("alice")
      const delivery = await transport.send({ platform: "irc", chatId: "#hermes", text: "pong irc" })
      expect(delivery.ok).toBe(true)
      for (let i = 0; i < 50 && !stub.received.includes("PRIVMSG #hermes :pong irc"); i += 1) await pacedSleep(10)
      expect(stub.received).toContain(`PASS ${SENTINEL}`)
      expect(stub.received).toContain("NICK hermes-bot")
      expect(stub.received).toContain("USER hermes-bot 0 * :Hermes Agent")
      expect(stub.received).toContain("JOIN #hermes")
      expect(stub.received).toContain("PONG :stub-1")
      expect(stub.received).toContain("PRIVMSG #hermes :pong irc")
      const info = await transport.getChatInfo("#hermes")
      expect(info?.type).toBe("group")
      expectNoSentinel([delivery, failures])
      await transport.disconnect()
    } finally {
      stub.stop()
    }
  })
})

describe("hermes live transports: email-smtp (SMTP + IMAP TCP stubs)", () => {
  test("#given stub SMTP/IMAP servers #when connect probes both, send captures DATA, IMAP poll dispatches #then AUTH LOGIN + UID FETCH wire shapes match the plugin", async () => {
    let dataLines: string[] = []
    let inData = false
    let authStage = 0
    const smtp = startTcpStub({
      onOpen(send) {
        send("220 stub ESMTP ready\r\n")
      },
      onLine(line, send) {
        if (inData) {
          if (line === ".") {
            inData = false
            send("250 queued\r\n")
          } else {
            dataLines.push(line)
          }
          return
        }
        if (line.startsWith("EHLO")) {
          send("250-stub greets\r\n250 AUTH LOGIN\r\n")
          return
        }
        if (line.startsWith("AUTH LOGIN")) {
          authStage = 1
          send("334 VXNlcm5hbWU6\r\n")
          return
        }
        if (authStage === 1) {
          authStage = 2
          send("334 UGFzc3dvcmQ6\r\n")
          return
        }
        if (authStage === 2) {
          authStage = 0
          send("235 authentication ok\r\n")
          return
        }
        if (line.startsWith("MAIL FROM")) {
          send("250 sender ok\r\n")
          return
        }
        if (line.startsWith("RCPT TO")) {
          send("250 recipient ok\r\n")
          return
        }
        if (line === "DATA") {
          inData = true
          dataLines = []
          send("354 end data with .\r\n")
          return
        }
        if (line === "QUIT") {
          send("221 bye\r\n")
          return
        }
        send("250 ok\r\n")
      },
    })
    const rawMail = "From: Alice <alice@example.com>\r\nSubject: hi there\r\nMessage-ID: <m3@stub>\r\nContent-Type: text/plain\r\n\r\nhello email body"
    let unseenServed = false
    const imap = startTcpStub({
      onOpen(send) {
        send("* OK IMAP stub ready\r\n")
      },
      onLine(line, send) {
        const tag = line.split(" ")[0] ?? "a1"
        const rest = line.slice(tag.length + 1)
        if (rest.startsWith("LOGIN")) {
          send(`${tag} OK LOGIN done\r\n`)
          return
        }
        if (rest.startsWith("SELECT")) {
          send(`* 3 EXISTS\r\n${tag} OK SELECT done\r\n`)
          return
        }
        if (rest.startsWith("UID SEARCH ALL")) {
          send(`* SEARCH 1 2\r\n${tag} OK\r\n`)
          return
        }
        if (rest.startsWith("UID SEARCH UNSEEN")) {
          if (!unseenServed) {
            unseenServed = true
            send(`* SEARCH 3\r\n${tag} OK\r\n`)
          } else {
            send(`* SEARCH\r\n${tag} OK\r\n`)
          }
          return
        }
        if (rest.startsWith("UID FETCH")) {
          send(`* 3 FETCH (UID 3 RFC822 {${rawMail.length}}\r\n${rawMail})\r\n${tag} OK\r\n`)
          return
        }
        if (rest.startsWith("LOGOUT")) {
          send(`* BYE logging out\r\n${tag} OK\r\n`)
          return
        }
        send(`${tag} OK\r\n`)
      },
    })
    try {
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createEmailTransport({
        token: SENTINEL,
        sleepMs: pacedSleep,
        config: {
          address: "me@example.com",
          smtpHost: "127.0.0.1",
          smtpPort: smtp.port,
          smtpSecurity: "plain",
          imapHost: "127.0.0.1",
          imapPort: imap.port,
          imapSecurity: "plain",
          pollIntervalSec: 0.05,
        },
      })
      expect(await transport.connect(connectOpts(bag, failures))).toBe(true)
      const event = await bag.next((e) => e.text === "hello email body")
      expect(event.userId).toBe("alice@example.com")
      const delivery = await transport.send({ platform: "email", chatId: "alice@example.com", text: "pong email" })
      expect(delivery.ok).toBe(true)
      expect(smtp.received.some((line) => line.startsWith("MAIL FROM:<me@example.com>"))).toBe(true)
      expect(smtp.received).toContain("RCPT TO:<alice@example.com>")
      expect(dataLines.join("\n")).toContain("Subject: Re: hi there")
      expect(dataLines.join("\n")).toContain("pong email")
      // AUTH LOGIN password traveled base64 to the stub only; the
      // sentinel must never appear in results or failures.
      expect(smtp.received.join("\n")).toContain(Buffer.from(SENTINEL, "utf8").toString("base64"))
      expectNoSentinel([delivery, failures])
      const info = await transport.getChatInfo("alice@example.com")
      expect(info?.type).toBe("dm")
      await transport.disconnect()
    } finally {
      smtp.stop()
      imap.stop()
    }
  })

  test("#given no SMTP host #when connect #then refuses naming EMAIL_SMTP_HOST", async () => {
    const restore = clearEnv(["EMAIL_ADDRESS", "EMAIL_PASSWORD", "EMAIL_SMTP_HOST", "EMAIL_IMAP_HOST"])
    try {
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createEmailTransport({ token: SENTINEL, config: { address: "me@example.com" } })
      expect(await transport.connect(connectOpts(bag, failures))).toBe(false)
      expect(failures.join("\n")).toContain("EMAIL_SMTP_HOST")
      expectNoSentinel(failures)
    } finally {
      restore()
    }
  })
})

describe("hermes live transports: google-chat-rest (REST + SA JWT stub)", () => {
  test("#given stub token endpoint + Chat API #when connect mints SA token and sends #then JWT assertion exchanged and messages.create posted", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
    void publicKey
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString()
    const stub = await startHttpStub((req) => {
      if (req.path === "/token") return jsonResponse({ access_token: "ya29.stub-token", expires_in: 3600 })
      if (req.method === "POST" && req.path === "/v1/spaces/AAA/messages") return jsonResponse({ name: "spaces/AAA/messages/m1" })
      if (req.method === "GET" && req.path === "/v1/spaces/AAA") return jsonResponse({ displayName: "Stub Space", spaceType: "ROOM" })
      return jsonResponse({}, 404)
    })
    try {
      const saJson = JSON.stringify({ client_email: "svc@proj.iam.gserviceaccount.com", private_key: pem, token_uri: `${stub.url}/token` })
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createGoogleChatTransport({ token: saJson, baseUrl: `${stub.url}/v1` })
      expect(await transport.connect(connectOpts(bag, failures))).toBe(true)
      const tokenReq = stub.requests.find((r) => r.path === "/token")
      expect(tokenReq?.body).toContain("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer")
      expect(tokenReq?.body).toContain("assertion=")
      const delivery = await transport.send({ platform: "google_chat", chatId: "spaces/AAA", text: "hello gchat" })
      expect(delivery.ok).toBe(true)
      expect(delivery.messageId).toBe("spaces/AAA/messages/m1")
      const sendReq = stub.requests.find((r) => r.path === "/v1/spaces/AAA/messages")
      expect(sendReq?.headers["authorization"]).toBe("Bearer ya29.stub-token")
      expect(JSON.parse(sendReq?.body ?? "{}")["text"]).toBe("hello gchat")
      const info = await transport.getChatInfo("spaces/AAA")
      expect(info?.name).toBe("Stub Space")
      expect(info?.type).toBe("group")
      const direct = await transport.ingest({ message: { name: "spaces/AAA/messages/in1", text: "hi gchat", sender: { name: "users/u1" }, space: { name: "spaces/AAA" }, thread: { name: "spaces/AAA/threads/t1" } } })
      expect(direct).toMatchObject({ accepted: true, dispatched: 1 })
      const pubsubPayload = { subscription: "projects/p/subscriptions/s", message: { data: Buffer.from(JSON.stringify({ message: { name: "spaces/AAA/messages/in2", text: "hi pubsub", sender: { name: "users/u2" }, space: { name: "spaces/AAA" } } }), "utf8").toString("base64") } }
      const viaPubsub = await transport.ingest(pubsubPayload)
      expect(viaPubsub).toMatchObject({ accepted: true, dispatched: 1 })
      const event = await bag.next((e) => e.text === "hi pubsub")
      expect(event.chatId).toBe("spaces/AAA")
      expectNoSentinel([delivery, failures])
      await transport.disconnect()
    } finally {
      stub.stop()
    }
  })

  test("#given no token #when connect #then refuses naming GOOGLE_CHAT_SERVICE_ACCOUNT_JSON", async () => {
    const restore = clearEnv(["GOOGLE_CHAT_SERVICE_ACCOUNT_JSON", "GOOGLE_APPLICATION_CREDENTIALS"])
    try {
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createGoogleChatTransport({})
      expect(await transport.connect(connectOpts(bag, failures))).toBe(false)
      expect(failures.join("\n")).toContain("GOOGLE_CHAT_SERVICE_ACCOUNT_JSON")
    } finally {
      restore()
    }
  })
})

describe("hermes live transports: line-webhook (signature + reply/push stub)", () => {
  test("#given stub LINE API #when signed ingest arrives #then dispatched and reply token consumed before push; bad signature refused", async () => {
    const order: string[] = []
    const stub = await startHttpStub((req) => {
      order.push(req.path)
      return jsonResponse({})
    })
    try {
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createLineTransport({ token: SENTINEL, baseUrl: stub.url, config: { channelSecret: "line-channel-secret" } })
      expect(await transport.connect(connectOpts(bag, failures))).toBe(true)
      const payload = { destination: "Ux", events: [{ type: "message", replyToken: "rt-1", source: { type: "user", userId: "U123" }, message: { id: "m1", type: "text", text: "hello line" } }] }
      const rawBody = JSON.stringify(payload)
      const signature = createHmac("sha256", "line-channel-secret").update(rawBody, "utf8").digest("base64")
      const bad = await transport.ingest(payload, { rawBody, headers: { "x-line-signature": "bad-signature" } })
      expect(bad).toMatchObject({ accepted: false, dispatched: 0 })
      const good = await transport.ingest(payload, { rawBody, headers: { "x-line-signature": signature } })
      expect(good).toMatchObject({ accepted: true, dispatched: 1 })
      const event = await bag.next()
      expect(event.text).toBe("hello line")
      const first = await transport.send({ platform: "line", chatId: "U123", text: "pong line" })
      expect(first.ok).toBe(true)
      const second = await transport.send({ platform: "line", chatId: "U123", text: "pong again" })
      expect(second.ok).toBe(true)
      expect(order[0]).toBe("/v2/bot/message/reply")
      expect(order[1]).toBe("/v2/bot/message/push")
      const pushReq = stub.requests.find((r) => r.path === "/v2/bot/message/push")
      expect(pushReq?.headers["authorization"]).toBe(`Bearer ${SENTINEL}`)
      expect(JSON.parse(pushReq?.body ?? "{}")["to"]).toBe("U123")
      const info = await transport.getChatInfo("U123")
      expect(info?.type).toBe("dm")
      expectNoSentinel([first, second, failures, bad])
      await transport.disconnect()
    } finally {
      stub.stop()
    }
  })
})

describe("hermes live transports: matrix-mautrix (sync poll + send stub)", () => {
  test("#given stub homeserver sync #when connect polls #then timeline dispatched, PUT send round-trips, room name resolved", async () => {
    let syncCalls = 0
    const stub = await startHttpStub((req) => {
      if (req.path === "/_matrix/client/v3/account/whoami") return jsonResponse({ user_id: "@bot:stub", home_server: "stub" })
      if (req.path === "/_matrix/client/v3/sync") {
        syncCalls += 1
        if (syncCalls === 1) {
          return jsonResponse({
            next_batch: "b1",
            rooms: { join: { "!room:stub": { timeline: { events: [{ event_id: "$e1", sender: "@alice:stub", room_id: "!room:stub", type: "m.room.message", content: { msgtype: "m.text", body: "hello matrix" } }] } } } },
          })
        }
        return jsonResponse({ next_batch: "b2", rooms: { join: {} } })
      }
      if (req.method === "PUT" && req.path.includes("/send/m.room.message/")) return jsonResponse({ event_id: "$sent1" })
      if (req.path.includes("/state/m.room.name/")) return jsonResponse({ name: "Stub Room" })
      return jsonResponse({}, 404)
    })
    try {
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createMatrixTransport({ token: SENTINEL, baseUrl: stub.url, sleepMs: pacedSleep, config: { pollIntervalMs: 10 } })
      expect(await transport.connect(connectOpts(bag, failures))).toBe(true)
      const event = await bag.next((e) => e.text === "hello matrix")
      expect(event.chatId).toBe("!room:stub")
      const delivery = await transport.send({ platform: "matrix", chatId: "!room:stub", text: "pong matrix" })
      expect(delivery.ok).toBe(true)
      expect(delivery.messageId).toBe("$sent1")
      const putReq = stub.requests.find((r) => r.method === "PUT")
      expect(putReq?.headers["authorization"]).toBe(`Bearer ${SENTINEL}`)
      expect(JSON.parse(putReq?.body ?? "{}")["body"]).toBe("pong matrix")
      expect(putReq?.path).toContain("/send/m.room.message/hermes_")
      const info = await transport.getChatInfo("!room:stub")
      expect(info?.name).toBe("Stub Room")
      expectNoSentinel([delivery, failures])
      await transport.disconnect()
    } finally {
      stub.stop()
    }
  })
})

describe("hermes live transports: ntfy-http (stream + publish stub)", () => {
  test("#given stub ntfy server #when connect subscribes #then NDJSON message dispatched, publish POST carries echo tag, 404 topic refuses by name", async () => {
    const stub = await startHttpStub((req) => {
      if (req.path === "/topic1/json") {
        return streamResponse(['{"event":"message","id":"n1","topic":"topic1","message":"hello ntfy"}\n'])
      }
      if (req.path === "/nope-topic/json") return jsonResponse({ error: "not found" }, 404)
      if (req.method === "POST" && req.path === "/topic1") return jsonResponse({ id: "pub1", event: "message" })
      return jsonResponse({}, 404)
    })
    try {
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createNtfyTransport({ token: SENTINEL, baseUrl: stub.url, config: { topic: "topic1" } })
      expect(await transport.connect(connectOpts(bag, failures))).toBe(true)
      const event = await bag.next((e) => e.text === "hello ntfy")
      expect(event.chatId).toBe("topic1")
      const delivery = await transport.send({ platform: "ntfy", chatId: "topic1", text: "pong ntfy" })
      expect(delivery.ok).toBe(true)
      expect(delivery.messageId).toBe("pub1")
      const pubReq = stub.requests.find((r) => r.method === "POST")
      expect(pubReq?.headers["x-tags"]).toBe("hermes-agent")
      expect(pubReq?.headers["authorization"]).toBe(`Bearer ${SENTINEL}`)
      expect(pubReq?.body).toBe("pong ntfy")
      const info = await transport.getChatInfo("topic1")
      expect(info).toEqual({ name: "topic1", type: "dm", chatId: "topic1" })
      expectNoSentinel([delivery, failures])
      await transport.disconnect()

      const bag2 = new EventBag()
      const failures2: string[] = []
      const missing = createNtfyTransport({ token: SENTINEL, baseUrl: stub.url, config: { topic: "nope-topic" } })
      expect(await missing.connect(connectOpts(bag2, failures2))).toBe(false)
      expect(failures2.join("\n")).toContain("NTFY_TOPIC")
      expectNoSentinel(failures2)
    } finally {
      stub.stop()
    }
  })
})

describe("hermes live transports: photon-sidecar (sidecar HTTP stub + spawn)", () => {
  const sidecarHandler = (req: CapturedRequest): Response => {
    if (req.path === "/healthz") return jsonResponse({ status: "ok" })
    if (req.path === "/inbound") {
      return streamResponse([
        JSON.stringify({ messageId: "pm1", space: { id: "space-1", type: "dm" }, sender: { id: "user-1" }, content: { type: "text", text: "hello photon" } }) + "\n",
      ])
    }
    if (req.path === "/send") return jsonResponse({ messageId: "pm-out-1" })
    return jsonResponse({}, 404)
  }

  test("#given an already-running sidecar stub #when connect #then /inbound NDJSON dispatched and /send round-trips with sidecar token header", async () => {
    const stub = await startHttpStub(sidecarHandler)
    try {
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createPhotonTransport({
        token: SENTINEL,
        baseUrl: stub.url,
        sleepMs: pacedSleep,
        config: { projectId: "proj-1", sidecarToken: "sidecar-token-1" },
      })
      expect(await transport.connect(connectOpts(bag, failures))).toBe(true)
      const event = await bag.next((e) => e.text === "hello photon")
      expect(event.chatId).toBe("space-1")
      const delivery = await transport.send({ platform: "photon", chatId: "space-1", text: "pong photon" })
      expect(delivery.ok).toBe(true)
      expect(delivery.messageId).toBe("pm-out-1")
      const sendReq = stub.requests.find((r) => r.path === "/send")
      expect(sendReq?.headers["x-hermes-sidecar-token"]).toBe("sidecar-token-1")
      expect(JSON.parse(sendReq?.body ?? "{}")["spaceId"]).toBe("space-1")
      expectNoSentinel([delivery, failures])
      await transport.disconnect()
    } finally {
      stub.stop()
    }
  })

  test("#given no sidecar yet #when connect spawns via runner script #then node argv recorded and healthz becomes ready", async () => {
    const probe = Bun.serve({ port: 0, fetch: () => new Response("probe") })
    const port = probe.port ?? 0
    probe.stop(true)
    const dir = tempDir("hermes-photon-")
    const logPath = join(dir, "argv.log")
    const serverPath = join(dir, "stub-sidecar.mjs")
    const scriptPath = join(dir, "fake-node")
    writeFileSync(
      serverPath,
      [
        `const port = Number(process.env.PHOTON_SIDECAR_PORT || ${port})`,
        "const server = Bun.serve({ port, async fetch(req) {",
        "  const path = new URL(req.url).pathname;",
        "  if (path === '/healthz') return Response.json({ status: 'ok' });",
        "  if (path === '/send') return Response.json({ messageId: 'spawned-out' });",
        "  if (path === '/inbound') { const s = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(JSON.stringify({ messageId: 'pm9', space: { id: 'space-9', type: 'dm' }, sender: { id: 'u9' }, content: { type: 'text', text: 'hello spawned photon' } }) + '\\n')); } }); return new Response(s); }",
        "  return new Response('nope', { status: 404 });",
        "} });",
        "setTimeout(() => process.exit(0), 20000);",
        "console.log('stub sidecar on ' + port);",
        "",
      ].join("\n"),
    )
    writeFileSync(scriptPath, `#!/bin/sh\necho "$@" >> ${logPath}\nexec bun ${serverPath}\n`, { mode: 0o755 })
    chmodSync(scriptPath, 0o755)
    try {
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createPhotonTransport({
        token: SENTINEL,
        commandRunner: createHermesSpeechCommandRunner(),
        sleepMs: pacedSleep,
        config: { projectId: "proj-1", sidecarPort: port, sidecarToken: "sidecar-token-1", nodeBin: scriptPath, sidecarScript: "sidecar/index.mjs", readyAttempts: 100, readyPollMs: 50 },
      })
      expect(await transport.connect(connectOpts(bag, failures))).toBe(true)
      const event = await bag.next((e) => e.text === "hello spawned photon")
      expect(event.chatId).toBe("space-9")
      const delivery = await transport.send({ platform: "photon", chatId: "space-9", text: "pong spawned" })
      expect(delivery.ok).toBe(true)
      expect(delivery.messageId).toBe("spawned-out")
      const argvLog = readFileSync(logPath, "utf8")
      expect(argvLog).toContain("sidecar/index.mjs")
      expect(argvLog).not.toContain(SENTINEL)
      expectNoSentinel([delivery, failures])
      await transport.disconnect()
    } finally {
      rmSync(dir, { recursive: true, force: true })
      await Bun.spawn(["pkill", "-f", "stub-sidecar.mjs"]).exited.catch(() => 1)
    }
  })

  test("#given throwing runner (missing node) #when connect #then refuses naming node binary", async () => {
    const restore = clearEnv(["PHOTON_PROJECT_ID", "PHOTON_PROJECT_SECRET", "PHOTON_SIDECAR_TOKEN"])
    try {
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createPhotonTransport({
        token: SENTINEL,
        baseUrl: "http://127.0.0.1:1",
        sleepMs: pacedSleep,
        commandRunner: {
          run: async () => {
            throw new Error("spawn ENOENT")
          },
        },
        config: { projectId: "proj-1", sidecarToken: "t", readyAttempts: 2, readyPollMs: 5 },
      })
      expect(await transport.connect(connectOpts(bag, failures))).toBe(false)
      expect(failures.join("\n")).toContain("node binary not found")
      expectNoSentinel(failures)
    } finally {
      restore()
    }
  })
})

describe("hermes live transports: raft-wake (bridge spawn argv + wake ingest)", () => {
  test("#given fake raft script #when connect #then bridge argv recorded; wake ingest dispatches prompt; content payload refused", async () => {
    const dir = tempDir("hermes-raft-")
    const logPath = join(dir, "argv.log")
    const scriptPath = join(dir, "raft")
    writeFileSync(scriptPath, `#!/bin/sh\necho "$@" >> ${logPath}\nexit 0\n`, { mode: 0o755 })
    chmodSync(scriptPath, 0o755)
    try {
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createRaftTransport({
        token: SENTINEL,
        commandRunner: createHermesSpeechCommandRunner(),
        sleepMs: noSleep,
        config: { profile: "agent-x", raftBin: scriptPath },
      })
      expect(await transport.connect(connectOpts(bag, failures))).toBe(true)
      let argvLog = ""
      for (let i = 0; i < 100; i += 1) {
        try {
          argvLog = readFileSync(logPath, "utf8")
          if (argvLog.includes("agent bridge")) break
        } catch {
          argvLog = ""
        }
        await pacedSleep(20)
      }
      expect(argvLog).toContain("--profile agent-x agent bridge --wake-adapter wake-channel --wake-channel-endpoint")
      const badToken = await transport.ingest({ eventId: "w0" }, { headers: { "x-raft-bridge-token": "wrong" } })
      expect(badToken).toMatchObject({ accepted: false, dispatched: 0 })
      const contentPayload = await transport.ingest({ eventId: "w1", text: "message body must not ride wakes" }, { headers: { "x-raft-bridge-token": SENTINEL } })
      expect(contentPayload).toMatchObject({ accepted: false, dispatched: 0 })
      expect(contentPayload.error).toContain("content_not_allowed")
      const good = await transport.ingest({ eventId: "w2" }, { headers: { "x-raft-bridge-token": SENTINEL } })
      expect(good).toMatchObject({ accepted: true, dispatched: 1 })
      const event = await bag.next()
      expect(event.text).toContain("Raft wake hint received")
      expect(event.chatId).toBe("agent-x")
      const send = await transport.send({ platform: "raft", chatId: "agent-x", text: "via raft CLI by the agent" })
      // Hermes plugin send() is a documented no-op (agent delivers via raft CLI).
      expect(send.ok).toBe(true)
      const info = await transport.getChatInfo("agent-x")
      expect(info?.name).toBe("raft/agent-x")
      expectNoSentinel([badToken, contentPayload, failures])
      await transport.disconnect()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("#given no RAFT_PROFILE #when connect #then refuses naming RAFT_PROFILE", async () => {
    const restore = clearEnv(["RAFT_PROFILE"])
    try {
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createRaftTransport({ token: SENTINEL, sleepMs: noSleep })
      expect(await transport.connect(connectOpts(bag, failures))).toBe(false)
      expect(failures.join("\n")).toContain("RAFT_PROFILE")
    } finally {
      restore()
    }
  })
})

describe("hermes live transports: signal-cli (daemon HTTP/SSE stub)", () => {
  test("#given stub signal-cli daemon #when connect #then /api/v1/check + SSE envelope dispatched, JSON-RPC send/getContact round-trip", async () => {
    const envelope = { envelope: { source: "+15550001111", timestamp: 111, dataMessage: { message: "hello signal", timestamp: 111 } } }
    const stub = await startHttpStub((req) => {
      if (req.path === "/api/v1/check") return jsonResponse({ status: "ok" })
      if (req.path === "/api/v1/events") return streamResponse([`data: ${JSON.stringify(envelope)}\n`])
      if (req.path === "/api/v1/rpc") {
        const body = JSON.parse(req.body || "{}") as Record<string, unknown>
        if (body["method"] === "send") return jsonResponse({ jsonrpc: "2.0", id: body["id"], result: { timestamp: 999 } })
        if (body["method"] === "getContact") return jsonResponse({ jsonrpc: "2.0", id: body["id"], result: { name: "Alice Signal" } })
        return jsonResponse({ jsonrpc: "2.0", id: body["id"], result: {} })
      }
      return jsonResponse({}, 404)
    })
    try {
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createSignalTransport({ baseUrl: stub.url, sleepMs: pacedSleep, config: { account: "+15559998888" } })
      expect(await transport.connect(connectOpts(bag, failures))).toBe(true)
      const event = await bag.next((e) => e.text === "hello signal")
      expect(event.userId).toBe("+15550001111")
      const delivery = await transport.send({ platform: "signal", chatId: "+15550001111", text: "pong signal" })
      expect(delivery.ok).toBe(true)
      expect(delivery.messageId).toBe("999")
      const groupDelivery = await transport.send({ platform: "signal", chatId: "group:gid-1", text: "pong group" })
      expect(groupDelivery.ok).toBe(true)
      const rpcBodies = stub.requests.filter((r) => r.path === "/api/v1/rpc").map((r) => JSON.parse(r.body) as Record<string, unknown>)
      const sendParams = rpcBodies.map((b) => b["params"] as Record<string, unknown>)
      expect(sendParams[0]?.["recipient"]).toEqual(["+15550001111"])
      expect(sendParams[0]?.["account"]).toBe("+15559998888")
      expect(sendParams[1]?.["groupId"]).toBe("gid-1")
      const info = await transport.getChatInfo("+15550001111")
      expect(info?.name).toBe("Alice Signal")
      expectNoSentinel([delivery, groupDelivery, failures])
      await transport.disconnect()
    } finally {
      stub.stop()
    }
  })

  test("#given daemon down #when connect #then refuses naming signal-cli daemon", async () => {
    const bag = new EventBag()
    const failures: string[] = []
    const transport = createSignalTransport({ baseUrl: "http://127.0.0.1:1", sleepMs: noSleep, config: { account: "+15559998888" } })
    expect(await transport.connect(connectOpts(bag, failures))).toBe(false)
    expect(failures.join("\n")).toContain("signal-cli daemon")
  })
})

describe("hermes live transports: simplex-ws (daemon WS stub)", () => {
  test("#given stub simplex-chat daemon #when connect #then newChatItems dispatched, /_send frame captured, /contacts getChatInfo round-trips", async () => {
    const sentFrames: string[] = []
    const stub = await startHttpStub(() => jsonResponse({}), {
      websocket: {
        open(send) {
          send(
            JSON.stringify({
              resp: {
                type: "newChatItems",
                chatItems: [{ chatInfo: { type: "direct", contact: { contactId: "42" } }, chatItem: { chatItemId: "item1", content: { msgContent: { type: "text", text: "hello simplex" } } } }],
              },
            }),
          )
          send(JSON.stringify({ resp: { type: "contactRequest", contactRequest: { contactRequestId: "7" } } }))
        },
        onMessage(text, send) {
          sentFrames.push(text)
          let frame: Record<string, unknown> = {}
          try {
            frame = JSON.parse(text) as Record<string, unknown>
          } catch {
            return
          }
          if (String(frame["cmd"]) === "/contacts") {
            send(JSON.stringify({ corrId: frame["corrId"], resp: { contacts: [{ contactId: "42", profile: { displayName: "Alice SimpleX" } }] } }))
          }
        },
      },
    })
    try {
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createSimplexTransport({ sleepMs: pacedSleep, config: { wsUrl: `ws://127.0.0.1:${stub.port}` } })
      expect(await transport.connect(connectOpts(bag, failures))).toBe(true)
      const event = await bag.next((e) => e.text === "hello simplex")
      expect(event.chatId).toBe("42")
      const delivery = await transport.send({ platform: "simplex", chatId: "42", text: "pong simplex" })
      expect(delivery.ok).toBe(true)
      const info = await transport.getChatInfo("42")
      expect(info?.name).toBe("Alice SimpleX")
      const joined = sentFrames.join("\n")
      expect(joined).toContain("/accept 7")
      expect(joined).toContain("/_send @42 json")
      expect(joined).toContain("pong simplex")
      expectNoSentinel([delivery, failures, joined])
      await transport.disconnect()
    } finally {
      stub.stop()
    }
  })
})

describe("hermes live transports: teams-botframework (JWT + token stub)", () => {
  test("#given stub JWKS/token/activities #when signed activity ingests and send posts #then RS256 verified, bad signature refused, token cached", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
    const jwk = { ...(publicKey.export({ format: "jwk" }) as Record<string, string>), kid: "k1" }
    const tenant = "11111111-2222-3333-4444-555555555555"
    const clientId = "teams-client-id"
    const signJwt = (claims: Record<string, unknown>, key: typeof privateKey = privateKey): string => {
      const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "k1", typ: "JWT" }), "utf8").toString("base64url")
      const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url")
      const signature = cryptoSign("RSA-SHA256", Buffer.from(`${header}.${payload}`, "utf8"), key).toString("base64url")
      return `${header}.${payload}.${signature}`
    }
    const stub = await startHttpStub((req) => {
      if (req.path === "/keys") return jsonResponse({ keys: [jwk] })
      if (req.path === "/oauth/token") return jsonResponse({ access_token: "bf-access-token", expires_in: 3600 })
      if (req.path.startsWith("/v3/conversations/")) return jsonResponse({ id: "activity-1" })
      return jsonResponse({}, 404)
    })
    try {
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createTeamsTransport({
        token: SENTINEL,
        baseUrl: `${stub.url}/`,
        sleepMs: noSleep,
        config: { clientId, tenantId: tenant, tokenUrl: `${stub.url}/oauth/token`, jwksUrl: `${stub.url}/keys` },
      })
      expect(await transport.connect(connectOpts(bag, failures))).toBe(true)
      const claims = { aud: `api://${clientId}`, iss: "https://api.botframework.com", tid: tenant, exp: Math.floor(Date.now() / 1000) + 600 }
      const activity = { type: "message", id: "a1", text: "hello teams", conversation: { id: "conv1" }, from: { id: "u1" }, serviceUrl: `${stub.url}/` }
      const goodToken = signJwt(claims)
      const badResult = await transport.ingest(activity, { headers: { authorization: `Bearer ${signJwt(claims).slice(0, -4)}tampered` } })
      expect(badResult).toMatchObject({ accepted: false, dispatched: 0 })
      const good = await transport.ingest(activity, { headers: { authorization: `Bearer ${goodToken}` } })
      expect(good).toMatchObject({ accepted: true, dispatched: 1 })
      const event = await bag.next()
      expect(event.text).toBe("hello teams")
      const delivery = await transport.send({ platform: "teams", chatId: "conv1", text: "pong teams" })
      expect(delivery.ok).toBe(true)
      expect(delivery.messageId).toBe("activity-1")
      const tokenReq = stub.requests.find((r) => r.path === "/oauth/token")
      expect(tokenReq?.body).toContain("grant_type=client_credentials")
      expect(tokenReq?.body).toContain(`client_id=${clientId}`)
      expect(tokenReq?.body).toContain("scope=https%3A%2F%2Fapi.botframework.com%2F.default")
      const actReq = stub.requests.find((r) => r.path.startsWith("/v3/conversations/"))
      expect(actReq?.headers["authorization"]).toBe("Bearer bf-access-token")
      expect(JSON.parse(actReq?.body ?? "{}")["text"]).toBe("pong teams")
      const again = await transport.send({ platform: "teams", chatId: "conv1", text: "pong again" })
      expect(again.ok).toBe(true)
      expect(stub.requests.filter((r) => r.path === "/oauth/token").length).toBe(1)
      expectNoSentinel([delivery, again, failures, badResult])
      await transport.disconnect()
    } finally {
      stub.stop()
    }
  })

  test("#given missing tenant #when connect #then refuses naming TEAMS_* envs", async () => {
    const restore = clearEnv(["TEAMS_CLIENT_ID", "TEAMS_CLIENT_SECRET", "TEAMS_TENANT_ID"])
    try {
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createTeamsTransport({ token: SENTINEL })
      expect(await transport.connect(connectOpts(bag, failures))).toBe(false)
      expect(failures.join("\n")).toContain("TEAMS_CLIENT_ID")
      expectNoSentinel(failures)
    } finally {
      restore()
    }
  })
})

describe("hermes live transports: twilio-rest (Twilio API + signature stub)", () => {
  test("#given stub Messages.json #when send posts Basic form, signed ingest dispatches, bad signature refused", async () => {
    const stub = await startHttpStub((req) => {
      if (req.path === "/ACCT123/Messages.json") return jsonResponse({ sid: "SM123", status: "queued" })
      return jsonResponse({}, 404)
    })
    try {
      const webhookUrl = "https://example.com/webhooks/twilio"
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createTwilioTransport({
        token: SENTINEL,
        baseUrl: stub.url,
        sleepMs: noSleep,
        config: { accountSid: "ACCT123", fromNumber: "+15559998888", webhookUrl },
      })
      expect(await transport.connect(connectOpts(bag, failures))).toBe(true)
      const delivery = await transport.send({ platform: "sms", chatId: "+15550001111", text: "pong sms" })
      expect(delivery.ok).toBe(true)
      expect(delivery.messageId).toBe("SM123")
      const sendReq = stub.requests.find((r) => r.path === "/ACCT123/Messages.json")
      expect(sendReq?.headers["authorization"]).toBe(`Basic ${Buffer.from(`ACCT123:${SENTINEL}`, "ascii").toString("base64")}`)
      const form = new URLSearchParams(sendReq?.body ?? "")
      expect(form.get("From")).toBe("+15559998888")
      expect(form.get("To")).toBe("+15550001111")
      expect(form.get("Body")).toBe("pong sms")
      const params: Record<string, string> = { MessageSid: "SM1", From: "+15550001111", To: "+15559998888", Body: "hello sms" }
      const dataToSign = webhookUrl + Object.keys(params).sort().map((k) => `${k}${params[k]}`).join("")
      const signature = createHmac("sha1", SENTINEL).update(dataToSign, "utf8").digest("base64")
      const bad = await transport.ingest(params, { headers: { "x-twilio-signature": "invalid" } })
      expect(bad).toMatchObject({ accepted: false, dispatched: 0 })
      const good = await transport.ingest(params, { headers: { "x-twilio-signature": signature } })
      expect(good).toMatchObject({ accepted: true, dispatched: 1 })
      const event = await bag.next()
      expect(event.text).toBe("hello sms")
      expect(event.chatId).toBe("+15550001111")
      expectNoSentinel([delivery, failures, bad])
      await transport.disconnect()
    } finally {
      stub.stop()
    }
  })
})

describe("hermes live transports: whatsapp-bridge (Baileys bridge HTTP stub)", () => {
  test("#given stub bridge health/messages/send/chat #when connect polls #then inbound dispatched, JID send round-trips; missing bridge refuses by script name", async () => {
    let polls = 0
    const stub = await startHttpStub((req) => {
      if (req.path === "/health") return jsonResponse({ status: "ok", session: "stub-session" })
      if (req.path === "/messages") {
        polls += 1
        if (polls === 1) return jsonResponse([{ chatId: "15551234@s.whatsapp.net", senderId: "15551234@s.whatsapp.net", messageId: "wm1", body: "hello whatsapp", isGroup: false }])
        return jsonResponse([])
      }
      if (req.path === "/send") return jsonResponse({ messageId: "wm-out-1" })
      if (req.path.startsWith("/chat/")) return jsonResponse({ name: "Alice WA", isGroup: false })
      return jsonResponse({}, 404)
    })
    try {
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createWhatsappBridgeTransport({ token: SENTINEL, baseUrl: stub.url, sleepMs: pacedSleep, config: { pollIntervalMs: 10 } })
      expect(await transport.connect(connectOpts(bag, failures))).toBe(true)
      const event = await bag.next((e) => e.text === "hello whatsapp")
      expect(event.chatId).toBe("15551234@s.whatsapp.net")
      const delivery = await transport.send({ platform: "whatsapp", chatId: "15551234", text: "pong whatsapp" })
      expect(delivery.ok).toBe(true)
      expect(delivery.messageId).toBe("wm-out-1")
      const sendReq = stub.requests.find((r) => r.path === "/send")
      expect(sendReq?.headers["authorization"]).toBe(`Bearer ${SENTINEL}`)
      const sendBody = JSON.parse(sendReq?.body ?? "{}") as Record<string, unknown>
      expect(sendBody["chatId"]).toBe("15551234@s.whatsapp.net")
      expect(sendBody["message"]).toBe("pong whatsapp")
      const info = await transport.getChatInfo("15551234")
      expect(info?.name).toBe("Alice WA")
      expectNoSentinel([delivery, failures])
      await transport.disconnect()

      const bag2 = new EventBag()
      const failures2: string[] = []
      const missing = createWhatsappBridgeTransport({ baseUrl: "http://127.0.0.1:1", sleepMs: noSleep })
      expect(await missing.connect(connectOpts(bag2, failures2))).toBe(false)
      expect(failures2.join("\n")).toContain("WHATSAPP_BRIDGE_SCRIPT")
    } finally {
      stub.stop()
    }
  })
})

describe("hermes live transports: whatsapp-cloud-graph (Graph + webhook stub)", () => {
  test("#given stub Graph API #when send posts messages envelope; signed webhook ingests; bad signature refused; handshake echoes challenge", async () => {
    const stub = await startHttpStub((req) => {
      if (req.path === "/v20.0/PHONE123/messages") return jsonResponse({ messaging_product: "whatsapp", messages: [{ id: "wamid.1" }] })
      return jsonResponse({}, 404)
    })
    try {
      const bag = new EventBag()
      const failures: string[] = []
      const transport = createWhatsappCloudTransport({
        token: SENTINEL,
        baseUrl: stub.url,
        sleepMs: noSleep,
        config: { phoneNumberId: "PHONE123", appSecret: "wa-app-secret", verifyToken: "verify-me" },
      })
      expect(await transport.connect(connectOpts(bag, failures))).toBe(true)
      const delivery = await transport.send({ platform: "whatsapp_cloud", chatId: "15551234", text: "pong cloud" })
      expect(delivery.ok).toBe(true)
      expect(delivery.messageId).toBe("wamid.1")
      const sendReq = stub.requests.find((r) => r.path === "/v20.0/PHONE123/messages")
      expect(sendReq?.headers["authorization"]).toBe(`Bearer ${SENTINEL}`)
      const sendBody = JSON.parse(sendReq?.body ?? "{}") as Record<string, unknown>
      expect(sendBody).toMatchObject({ messaging_product: "whatsapp", to: "15551234", type: "text", text: { body: "pong cloud" } })
      const payload = { entry: [{ changes: [{ value: { messages: [{ id: "m1", from: "15551234", type: "text", text: { body: "hello cloud" } }] } }] }] }
      const rawBody = JSON.stringify(payload)
      const signature = `sha256=${createHmac("sha256", "wa-app-secret").update(rawBody, "utf8").digest("hex")}`
      const bad = await transport.ingest(payload, { rawBody, headers: { "x-hub-signature-256": "sha256=deadbeef" } })
      expect(bad).toMatchObject({ accepted: false, dispatched: 0 })
      const good = await transport.ingest(payload, { rawBody, headers: { "x-hub-signature-256": signature } })
      expect(good).toMatchObject({ accepted: true, dispatched: 1 })
      const event = await bag.next()
      expect(event.text).toBe("hello cloud")
      expect(transport.verifyWebhookHandshake({ "hub.mode": "subscribe", "hub.verify_token": "verify-me", "hub.challenge": "ch-1" })).toBe("ch-1")
      expect(transport.verifyWebhookHandshake({ "hub.mode": "subscribe", "hub.verify_token": "nope", "hub.challenge": "ch-1" })).toBeNull()
      const info = await transport.getChatInfo("15551234")
      expect(info).toEqual({ name: "15551234", type: "dm", chatId: "15551234" })
      expectNoSentinel([delivery, failures, bad])
      await transport.disconnect()
    } finally {
      stub.stop()
    }
  })
})

describe("hermes auth endpoints table", () => {
  test("#given every flow in HERMES_AUTH_FLOWS #when looked up by flowId and profileId #then https endpoints present except documented config/discovery-only flows, and no URL carries a secret", () => {
    // Config-only / discovery-only exceptions, per Hermes source:
    // - generic-plugin-pkce: plugin declares endpoints (auth_oauth_pkce_plugin.py OAuthPKCEConfig); Hermes ships no defaults.
    // - xai-device tokenUrl: resolved from OIDC discovery at runtime (auth_xai.py _xai_oauth_discovery); no static default ships.
    // - openrouter-pkce / anthropic-hermes-pkce: redirect PKCE flows with no device-code endpoint (auth_openrouter.py; anthropic_credentials.py).
    const exceptions: Record<string, string> = {
      "generic-plugin-pkce": "config-only plugin endpoints",
      "xai-device": "discovery-resolved tokenUrl",
      "openrouter-pkce": "no device-code endpoint (redirect PKCE)",
      "anthropic-hermes-pkce": "no device-code endpoint (redirect PKCE)",
      qwen: "unsupported discontinued flow (endpoints recorded only)",
    }
    for (const [flowId, flow] of Object.entries(HERMES_AUTH_FLOWS)) {
      const entry = HERMES_AUTH_ENDPOINTS[flowId]
      expect(entry, `missing endpoints entry for flow ${flowId}`).toBeDefined()
      const byProfile = HERMES_AUTH_ENDPOINTS[flow.profileId]
      expect(byProfile, `missing profile alias ${flow.profileId} for flow ${flowId}`).toBeDefined()
      const urls = [entry?.deviceCodeUrl, entry?.userCodeUrl, entry?.tokenUrl].filter((u) => u !== undefined)
      if (exceptions[flowId] === undefined) {
        expect(urls.length, `flow ${flowId} should carry https endpoints`).toBeGreaterThan(0)
      }
      for (const url of urls) {
        expect(url?.startsWith("https://"), `non-https endpoint ${url} for ${flowId}`).toBe(true)
        expect(url).not.toContain(SENTINEL)
        expect(url).not.toContain("secret")
        expect(url).not.toContain("?")
      }
    }
    expect(HERMES_AUTH_ENDPOINTS["nous-device"]?.clientId).toBe("hermes-cli")
    expect(HERMES_AUTH_ENDPOINTS["openai-codex"]?.tokenUrl).toBe("https://auth.openai.com/oauth/token")
    expect(HERMES_AUTH_ENDPOINTS["xai-device"]?.deviceCodeUrl).toBe("https://auth.x.ai/oauth2/device/code")
    expect(HERMES_AUTH_ENDPOINTS["xai-device"]?.tokenUrl).toBeUndefined()
    expect(HERMES_AUTH_ENDPOINTS["minimax-oauth"]?.userCodeUrl).toBe("https://api.minimax.io/oauth/code")
    expect(HERMES_AUTH_ENDPOINTS["generic-plugin-pkce"]).toEqual({})
  })

  test("#given the endpoints table wired into createFetchTransport #when polling codex-device against a stub fetchImpl #then token completes; generic-plugin-pkce refuses by name", async () => {
    const transport = createFetchTransport({
      endpoints: HERMES_AUTH_ENDPOINTS,
      fetchImpl: async () => ({
        status: 200,
        json: async () => ({ access_token: "stub-access", refresh_token: "stub-refresh", expires_in: 3600 }),
        text: async () => "{}",
      }),
    })
    const poll = transport.poll
    if (poll === undefined) throw new Error("fetch transport poll missing")
    const polled = await poll({ flowId: "codex-device", profileId: "openai-codex" })
    expect(polled.status).toBe("complete")
    let pollError: unknown
    try {
      await poll({ flowId: "generic-plugin-pkce", profileId: "plugin" })
    } catch (error) {
      pollError = error
    }
    expect(pollError).toBeInstanceOf(Error)
    expect((pollError as { code?: string }).code).toBe("missing_endpoint")
    expect((pollError as Error).message).toContain("endpoints.plugin.tokenUrl")
  })
})

describe("hermes MCP OAuth dep (cached, exchange, begin-refusal)", () => {
  test("#given grant store + stub token endpoint #when authorize called #then begin refuses naming authorization URL, queued grant exchanges to Bearer header and persists by ref, cache serves afterwards", async () => {
    const grantStore = createHermesAuthGrantStore({})
    const saved: Array<{ profileId: string; accessToken: string }> = []
    let tokenHits = 0
    const dep = createHermesMcpOAuthDep({
      grantStore,
      fetcher: async (req) => {
        tokenHits += 1
        expect(req.url).toBe("https://idp.example.test/token")
        expect(req.body).toContain("code=code-1")
        expect(req.body).toContain("code_verifier=ver-1")
        return { status: 200, json: { access_token: SENTINEL, refresh_token: "refresh-1", expires_in: 3600 }, text: "", headers: {} }
      },
      configByServer: {
        srv: { authorizationUrl: "https://idp.example.test/authorize", tokenUrl: "https://idp.example.test/token", clientId: "mcp-client", scopes: ["read"] },
      },
      tokenStore: {
        saveTokens: async (input) => {
          saved.push({ profileId: input.profileId, accessToken: input.tokens.accessToken })
          return `file:/stub/${input.profileId}.secret`
        },
      },
    })

    await expect(dep.authorize("nope")).rejects.toThrow("mcp_oauth_config_missing")
    await expect(dep.authorize("nope")).rejects.toThrow("'nope'")

    let beginError = ""
    try {
      await dep.authorize("srv")
    } catch (error) {
      beginError = error instanceof Error ? error.message : String(error)
    }
    expect(beginError).toContain("mcp_oauth_required")
    expect(beginError).toContain("https://idp.example.test/authorize")
    expect(beginError).toContain("code_challenge=")
    expect(beginError).not.toContain("ver-1")
    expect(beginError).not.toContain(SENTINEL)
    expect(grantStore.pendingCount()).toBe(1)

    dep.handleGrant({ code: "code-1", verifier: "ver-1", profileId: "srv" })
    const granted = await dep.authorize("srv")
    expect(granted.headers["Authorization"]).toBe(`Bearer ${SENTINEL}`)
    expect(tokenHits).toBe(1)
    expect(saved).toEqual([{ profileId: "srv", accessToken: SENTINEL }])
    expect(granted.headers["Authorization"]).not.toContain("file:")

    const cached = await dep.authorize("srv")
    expect(cached.headers["Authorization"]).toBe(`Bearer ${SENTINEL}`)
    expect(tokenHits).toBe(1)
  })

  test("#given token endpoint refusal #when queued grant exchanges #then error names server + HTTP status without echoing code/verifier/token material", async () => {
    const grantStore = createHermesAuthGrantStore({})
    const dep = createHermesMcpOAuthDep({
      grantStore,
      fetcher: async () => ({ status: 400, json: { error: "invalid_grant" }, text: "", headers: {} }),
      configByServer: { srv: { authorizationUrl: "https://idp.example.test/authorize", tokenUrl: "https://idp.example.test/token", clientId: "mcp-client" } },
    })
    dep.handleGrant({ code: "code-secret-1", verifier: "verifier-secret-1", profileId: "srv" })
    let message = ""
    try {
      await dep.authorize("srv")
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toContain("mcp_oauth_exchange_failed")
    expect(message).toContain("'srv'")
    expect(message).toContain("400")
    expect(message).not.toContain("code-secret-1")
    expect(message).not.toContain("verifier-secret-1")
  })
})

const liveTransportsSentinelSelfCheck: HermesIngestTransport[] = []
void liveTransportsSentinelSelfCheck


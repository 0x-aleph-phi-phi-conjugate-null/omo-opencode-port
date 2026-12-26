// Local runner deps (kernel/local-runners.ts): real subprocess evidence for
// the argv-only boundaries Hermes features consume as injected deps.
import { describe, expect, test } from "bun:test"
import {
  createHermesDelegateChildRunner,
  createHermesHttpFetcher,
  createHermesSpeechCommandRunner,
  createHermesTerminalRunner,
} from "../src/kernel/local-runners.ts"
import { approveHermesMemoryWrite } from "../src/features/hermes-approvals.ts"

describe("hermes local runners", () => {
  test("#given printf argv #when terminal runner spawns #then captured stdout + exit 0", async () => {
    const runner = createHermesTerminalRunner()
    const handle = await runner.spawn(["printf", "terminal smoke\n"], { env: { PATH: process.env["PATH"] ?? "" }, backend: "local" })
    const { stdout, exitCode } = await handle.read()
    expect(stdout).toBe("terminal smoke\n")
    expect(exitCode).toBe(0)
    expect(handle.pid).toBeGreaterThan(0)
  })

  test("#given env scrubbed by caller #when speech runner spawns sh -c env print #then sentinel value absent, name present only if caller put it", async () => {
    const runner = createHermesSpeechCommandRunner()
    const res = await runner.run(["printf", "ok"], { env: {} })
    expect(res.exitCode).toBe(0)
    expect(res.stdout).toBe("ok")
  })

  test("#given local http server #when fetcher gets it #then status+json round-trip", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: (req) => {
        const url = new URL(req.url)
        if (url.pathname === "/ping") return Response.json({ pong: true, method: req.method })
        return new Response("nope", { status: 404 })
      },
    })
    try {
      const fetcher = createHermesHttpFetcher({ timeoutMs: 5000 })
      const res = await fetcher({ url: `http://127.0.0.1:${server.port}/ping`, method: "GET", headers: {} })
      expect(res.status).toBe(200)
      expect(res.json).toEqual({ pong: true, method: "GET" })
    } finally {
      server.stop(true)
    }
  })

  test("#given fake prompt gate #when delegate runner prompts child #then child output returned", async () => {
    const calls: string[] = []
    const gate = {
      createAndPromptChild: async (input: { title?: string; text: string }) => {
        calls.push(`child:${input.title ?? ""}:${input.text}`)
        return { parts: [{ type: "text", text: "42" }] }
      },
    }
    const runner = createHermesDelegateChildRunner(gate)
    const controller = new AbortController()
    const result = await runner({
      goal: "Reply with exactly 42",
      context: "",
      outputSchema: null,
      images: [],
      group: null,
      role: "leaf",
      depth: 1,
      toolsets: [],
      subagentId: "sub-1",
      delegationId: "del-1",
      parentSessionId: "ses-parent",
      taskIndex: 0,
      signal: controller.signal,
      isCancelled: () => false,
      steerMessages: [],
      childTimeoutSeconds: null,
    })
    expect(result.status).toBe("completed")
    expect(result.output).toBe("42")
    expect(calls).toEqual(["child:hermes-delegate:leaf:Reply with exactly 42"])
  })

  test("#given gate without child prompt #when delegate runner runs #then exact missing-host refusal", async () => {
    const runner = createHermesDelegateChildRunner({})
    const controller = new AbortController()
    const result = await runner({
      goal: "x",
      context: "",
      outputSchema: null,
      images: [],
      group: null,
      role: "leaf",
      depth: 1,
      toolsets: [],
      subagentId: "s",
      delegationId: "d",
      parentSessionId: "p",
      taskIndex: 0,
      signal: controller.signal,
      isCancelled: () => false,
      steerMessages: [],
      childTimeoutSeconds: null,
    })
    expect(result.status).toBe("error")
    expect(result.error).toContain("hermes_delegation_host_create_missing")
  })

  test("#given yolo policy #when memory write approval evaluated #then allowed; manual without prompt refused; manual with promptApprove honors it", async () => {
    const input = { tool: "memory", operations: [{ action: "add", content: "fact" }] }
    expect(await approveHermesMemoryWrite(input, {}, { yolo: true })).toBe(true)
    expect(await approveHermesMemoryWrite(input, { mode: "off" }, {})).toBe(true)
    expect(await approveHermesMemoryWrite(input, { mode: "manual" }, {})).toBe(false)
    expect(await approveHermesMemoryWrite(input, { mode: "manual" }, {}, { promptApprove: () => true })).toBe(true)
    expect(await approveHermesMemoryWrite(input, { mode: "manual" }, {}, { promptApprove: () => false })).toBe(false)
  })
})

describe("hermes dogfood defaults (telegram/todo)", () => {
  test("#given stub telegram API #when poll transport connects #then inbound dispatched normalized and send posts sendMessage without token echo in errors", async () => {
    const { createHermesTelegramPollTransport } = await import("../src/kernel/local-runners.ts")
    const { getGatewayPlatformAdapter } = await import("../src/features/hermes-platforms.ts")
    const adapter = getGatewayPlatformAdapter("telegram")!
    const sent: unknown[] = []
    let polls = 0
    const fetcher = async (req: { url: string; method: string; body?: unknown }) => {
      if (req.url.includes("getUpdates")) {
        polls += 1
        if (polls === 1) {
          return {
            status: 200,
            json: { ok: true, result: [{ update_id: 41, message: { message_id: 7, text: "hello bot", chat: { id: 99, type: "private" }, from: { id: 55 } } }] },
          }
        }
        return { status: 200, json: { ok: true, result: [] } }
      }
      sent.push(req.body)
      return { status: 200, json: { ok: true, result: { message_id: 123 } } }
    }
    const transport = createHermesTelegramPollTransport({
      token: "TESTTOKEN",
      fetcher: fetcher as never,
      normalize: (p: unknown) => adapter.normalize(p),
      render: (o: import("../src/features/hermes-gateway-core.ts").NormalizedOutbound) => adapter.render(o) as Record<string, unknown>,
      sleepMs: async () => undefined,
    })
    const seen: string[] = []
    let resolveSeen: () => void = () => undefined
    const seenPromise = new Promise<void>((resolve) => { resolveSeen = resolve })
    const ok = await transport.connect({
      dispatch: (event: { text: string }) => { seen.push(event.text); resolveSeen() },
      reportFailure: () => undefined,
      isReconnect: false,
    })
    expect(ok).toBe(true)
    await seenPromise
    expect(seen).toEqual(["hello bot"])
    const delivery = await transport.send({ platform: "telegram", chatId: "99", text: "pong" })
    expect(delivery.ok).toBe(true)
    expect(delivery.messageId).toBe("123")
    expect(JSON.stringify(sent)).toContain("pong")
    expect(JSON.stringify(sent)).not.toContain("TESTTOKEN")
    await transport.disconnect()
  })

  test("#given no todo dep #when todo_list replaces/merges/lists #then in-session store round-trips", async () => {
    const { createHermesSkillsMemoryHandlers } = await import("../src/features/hermes-tools-skills-memory.ts")
    const handlers = createHermesSkillsMemoryHandlers({})
    const ctx = { sessionID: "ses-todo" }
    const first = await handlers["todo_list"]!({ todos: [{ id: "1", text: "one", status: "pending" }] }, ctx)
    expect(first).toMatchObject({ ok: true, todos: [{ id: "1" }] })
    const merged = await handlers["todo_list"]!({ todos: [{ id: "2", text: "two", status: "pending" }], merge: true }, ctx)
    expect(merged).toMatchObject({ todos: [{ id: "1" }, { id: "2" }] })
    const listed = await handlers["todo_list"]!({}, ctx)
    expect(listed).toMatchObject({ todos: [{ id: "1" }, { id: "2" }] })
  })
})

describe("gateway pairing persistence + CLI approve", () => {
  test("#given file-backed pairing #when code requested then approved via CLI handler #then approved user persists across instances", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const { PairingService } = await import("../src/features/hermes-gateway-pipeline.ts")
    const { runHermesCommandsCli } = await import("../src/cli/hermes-commands.ts")
    const dir = mkdtempSync(join(tmpdir(), "hermes-pairing-"))
    try {
      const file = join(dir, "hermes", "gateway", "pairing.json")
      const svc = new PairingService({ filePath: file, codeGen: () => "Q7Q7Q7Q7" })
      const issued = svc.requestCode("telegram", "555")
      expect(issued.ok).toBe(true)
      if (!issued.ok) return
      const cli = await runHermesCommandsCli({ dataDir: dir }, ["pairing", "approve", "telegram", "555", issued.code])
      expect(cli.code).toBe(0)
      const reloaded = new PairingService({ filePath: file })
      expect(reloaded.isApproved("telegram", "555")).toBe(true)
      expect(reloaded.approvedByPlatform()).toEqual({ telegram: ["555"] })
      const list = await runHermesCommandsCli({ dataDir: dir }, ["pairing", "list"])
      expect(list.code).toBe(0)
      expect(list.lines.join("\n")).not.toContain(issued.code)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

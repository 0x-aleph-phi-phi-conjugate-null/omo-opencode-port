import { describe, expect, test } from "bun:test"
import { createServer } from "node:http"
import { createFallbackFeature, createIsolationFeature, nextModel, type SwitchModelInput } from "../src/features/fallback-isolation.ts"
import { createOpenclawFeature, createTmuxFeature } from "../src/features/tmux-openclaw.ts"
import type { FeatureContext, Registration } from "../src/kernel/micro-feature.ts"
import { createFakeHost } from "../src/testing/fake-host.ts"

interface ToolDef { description: string; args: Record<string, unknown>; execute(args: Record<string, unknown>, ctx: { sessionID: string }): Promise<unknown> }
type EventHandler = (input: unknown) => Promise<unknown>
const toolCtx = { sessionID: "ses-test" }

function makeCtx<C>(config: C, services: Map<string, unknown> = new Map()): FeatureContext<C> {
  return {
    log: () => {}, location: { directory: "/tmp/project", worktree: "/tmp/project" }, options: {}, config,
    client: createFakeHost(),
    storage: { async get() { return undefined }, async set() {}, async delete() {} },
    paths: { agentDir: "/tmp/agent", dataDir: "/tmp/data", projectDir: "/tmp/project" },
    injector: { async inject() { return { status: "dispatched" as const } }, async isActive() { return false } },
    services, deferStartupWork: () => {},
  }
}
function toolOf(reg: Registration, name: string): ToolDef {
  const raw: unknown = reg.tools?.[name]
  if (raw === null || typeof raw !== "object" || !("execute" in raw)) throw new Error(`missing tool ${name}`)
  return raw as ToolDef
}
function eventHandlerOf(reg: Registration): EventHandler {
  const handler = reg.hooks?.find((h) => h.slot === "event")?.handler
  if (!handler) throw new Error("missing event hook")
  return handler as unknown as EventHandler
}

describe("#given tmux with injected probe reporting unavailable", () => {
  test("#when status/capture/send run #then unavailable and the runner is never called", async () => {
    // given
    const feature = createTmuxFeature({ probe: () => false, run: () => { throw new Error("runner must not be called") } })
    const reg = await feature.init(makeCtx({}))
    // when
    const status = await toolOf(reg, "tmux_status").execute({}, toolCtx)
    const captured = await toolOf(reg, "tmux_capture").execute({ pane: "%1" }, toolCtx)
    const sent = await toolOf(reg, "tmux_send").execute({ pane: "%1", text: "ls" }, toolCtx)
    // then
    expect(status).toEqual({ available: false })
    expect(captured).toEqual({ error: "tmux unavailable" })
    expect(sent).toEqual({ error: "tmux unavailable" })
  })
})

describe("#given tmux with injected probe and runner reporting available", () => {
  test("#when capture/send run #then they return runner stdout via capture-pane/send-keys", async () => {
    // given
    const calls: Array<[string, string[], { timeoutMs: number }]> = []
    const feature = createTmuxFeature({ probe: () => true, run: (file, args, options) => { calls.push([file, args, options]); return { stdout: "pane\n", status: 0 } } })
    const reg = await feature.init(makeCtx({}))
    // when
    const captured = await toolOf(reg, "tmux_capture").execute({ pane: "%2" }, toolCtx)
    const sent = await toolOf(reg, "tmux_send").execute({ pane: "%2", text: "make test" }, toolCtx)
    // then
    expect(captured).toEqual({ stdout: "pane\n" })
    expect(sent).toEqual({ stdout: "pane\n", sent: true })
    expect(calls).toEqual([
      ["tmux", ["capture-pane", "-p", "-t", "%2"], { timeoutMs: 5000 }],
      ["tmux", ["send-keys", "-l", "-t", "%2", "--", "make test"], { timeoutMs: 5000 }],
      ["tmux", ["send-keys", "-t", "%2", "Enter"], { timeoutMs: 5000 }],
    ])
  })

  test("#when pane/text are missing or the pane is invalid #then the runner is never called", async () => {
    // given
    const calls: string[][] = []
    const feature = createTmuxFeature({ probe: () => true, run: (_file, args) => { calls.push(args); return { stdout: "", status: 0 } } })
    const reg = await feature.init(makeCtx({}))
    // when
    const missingPane = await toolOf(reg, "tmux_capture").execute({}, toolCtx)
    const flagPane = await toolOf(reg, "tmux_capture").execute({ pane: "-p" }, toolCtx)
    const spacedPane = await toolOf(reg, "tmux_capture").execute({ pane: "%1 %2" }, toolCtx)
    const missingText = await toolOf(reg, "tmux_send").execute({ pane: "%1" }, toolCtx)
    // then
    expect(missingPane).toEqual({ error: "pane required" })
    expect(flagPane).toEqual({ error: "invalid pane: -p" })
    expect(spacedPane).toEqual({ error: "invalid pane: %1 %2" })
    expect(missingText).toEqual({ error: "text required" })
    expect(calls).toEqual([])
  })

  test("#when the runner exits nonzero, is signalled, or throws #then the failure is reported with stderr", async () => {
    // given
    const exited = await createTmuxFeature({ probe: () => true, run: () => ({ stdout: "", stderr: "can't find pane %9\n", status: 1 }) })
      .init(makeCtx({}))
    const signalled = await createTmuxFeature({ probe: () => true, run: () => ({ stdout: "", status: null }) }).init(makeCtx({}))
    const throwing = await createTmuxFeature({
      probe: () => true,
      run: () => { throw new Error("spawn tmux ETIMEDOUT") },
    }).init(makeCtx({}))
    // when
    const exitedResult = await toolOf(exited, "tmux_capture").execute({ pane: "%9" }, toolCtx)
    const signalledResult = await toolOf(signalled, "tmux_capture").execute({ pane: "%9" }, toolCtx)
    const thrownResult = await toolOf(throwing, "tmux_capture").execute({ pane: "%9" }, toolCtx)
    // then
    expect(exitedResult).toEqual({ error: "tmux exited 1: can't find pane %9", stdout: "" })
    expect(signalledResult).toEqual({ error: "tmux terminated without an exit status", stdout: "" })
    expect(thrownResult).toEqual({ error: "spawn tmux ETIMEDOUT", stdout: "" })
  })

  test("#when a custom timeoutMs is configured #then the runner receives it", async () => {
    // given
    const seen: Array<{ timeoutMs: number }> = []
    const feature = createTmuxFeature({
      probe: () => true,
      timeoutMs: 1234,
      run: (_file, _args, options) => { seen.push(options); return { stdout: "", status: 0 } },
    })
    const reg = await feature.init(makeCtx({}))
    // when
    await toolOf(reg, "tmux_capture").execute({ pane: "%1" }, toolCtx)
    // then
    expect(seen).toEqual([{ timeoutMs: 1234 }])
  })
})

describe("#given openclaw gated by config", () => {
  test("#when enabled is not true #then dispatch is disabled and the port is never called", async () => {
    // given
    const calls: unknown[] = []
    const reg = await createOpenclawFeature({ dispatch: async (request) => { calls.push(request) } }).init(makeCtx({}))
    // when
    const result = await toolOf(reg, "openclaw_dispatch").execute({ event: { type: "session.idle" } }, toolCtx)
    // then
    expect(result).toMatchObject({ disabled: true, dispatched: false })
    expect(String((result as { notice: string }).notice)).toContain("disabled")
    expect(String((result as { reason: string }).reason)).toContain("openclaw.enabled=true")
    expect(calls).toEqual([])
  })

  test("#when enabled is true without an endpoint or port #then dispatch reports disabled instead of fake-queueing", async () => {
    // given
    const reg = await createOpenclawFeature().init(makeCtx({ enabled: true }))
    // when
    const result = await toolOf(reg, "openclaw_dispatch").execute({ event: { type: "session.idle" } }, toolCtx)
    // then
    expect(result).toMatchObject({ disabled: true, dispatched: false })
    expect(String((result as { reason: string }).reason)).toContain("no endpoint configured")
    expect(result).not.toHaveProperty("queued")
  })

  test("#when an injected port is configured #then it receives endpoint/event/headers/timeout and its status wins", async () => {
    // given
    const requests: unknown[] = []
    const feature = createOpenclawFeature({
      dispatch: async (request) => { requests.push(request); return { status: 202 } },
    })
    const reg = await feature.init(makeCtx({ enabled: true, endpoint: "http://127.0.0.1:9/hook", headers: { authorization: "Bearer test" }, timeoutMs: 2500 }))
    const event = { type: "session.error", properties: { providerID: "anthropic" } }
    // when
    const result = await toolOf(reg, "openclaw_dispatch").execute({ event }, toolCtx)
    // then
    expect(result).toEqual({ dispatched: true, status: 202 })
    expect(requests).toEqual([
      { endpoint: "http://127.0.0.1:9/hook", event, headers: { authorization: "Bearer test" }, timeoutMs: 2500 },
    ])
  })

  test("#when an injected port runs without an endpoint #then it still dispatches with an empty endpoint", async () => {
    // given
    const requests: Array<{ endpoint: string }> = []
    const reg = await createOpenclawFeature({ dispatch: async (request) => { requests.push(request); return { ok: true } } })
      .init(makeCtx({ enabled: true }))
    // when
    const result = await toolOf(reg, "openclaw_dispatch").execute({ event: { type: "session.idle" } }, toolCtx)
    // then
    expect(result).toEqual({ dispatched: true })
    expect(requests.map((r) => r.endpoint)).toEqual([""])
  })

  test("#when the injected port fails or throws #then dispatch reports the failure, not success", async () => {
    // given
    const failing = await createOpenclawFeature({ dispatch: async () => ({ status: 503 }) }).init(makeCtx({ enabled: true, endpoint: "http://127.0.0.1:9/hook" }))
    const throwing = await createOpenclawFeature({
      dispatch: async () => { throw new Error("connection refused") },
    }).init(makeCtx({ enabled: true, endpoint: "http://127.0.0.1:9/hook" }))
    // when
    const failedResult = await toolOf(failing, "openclaw_dispatch").execute({ event: { type: "session.idle" } }, toolCtx)
    const thrownResult = await toolOf(throwing, "openclaw_dispatch").execute({ event: { type: "session.idle" } }, toolCtx)
    // then
    expect(failedResult).toEqual({ error: "openclaw dispatch failed with status 503", dispatched: false, status: 503 })
    expect(thrownResult).toEqual({ error: "openclaw dispatch failed: connection refused", dispatched: false })
  })

  test("#when the configured endpoint is not an http(s) URL #then dispatch refuses before any network call", async () => {
    // given
    const reg = await createOpenclawFeature().init(makeCtx({ enabled: true, endpoint: "ftp://example.invalid/hook" }))
    // when
    const result = await toolOf(reg, "openclaw_dispatch").execute({ event: { type: "session.idle" } }, toolCtx)
    // then
    expect(result).toEqual({ error: "invalid openclaw endpoint: ftp://example.invalid/hook", dispatched: false })
  })

  test("#when no port is injected #then the default port really POSTs the event JSON to the configured endpoint", async () => {
    // given
    const seen: Array<{ method: string; contentType: string; body: string }> = []
    let status = 201
    const server = createServer((req, res) => {
      let body = ""
      req.on("data", (chunk: Buffer) => { body += chunk.toString("utf8") })
      req.on("end", () => {
        seen.push({ method: req.method ?? "", contentType: String(req.headers["content-type"] ?? ""), body })
        res.statusCode = status
        res.end("ok")
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      const address = server.address()
      if (address === null || typeof address === "string") throw new Error("test server has no TCP address")
      const endpoint = `http://127.0.0.1:${address.port}/hook`
      const reg = await createOpenclawFeature().init(makeCtx({ enabled: true, endpoint }))
      const event = { type: "session.error", properties: { providerID: "anthropic" } }
      // when
      const okResult = await toolOf(reg, "openclaw_dispatch").execute({ event }, toolCtx)
      status = 500
      const failedResult = await toolOf(reg, "openclaw_dispatch").execute({ event }, toolCtx)
      // then
      expect(okResult).toEqual({ dispatched: true, status: 201 })
      expect(failedResult).toEqual({ error: "openclaw dispatch failed with status 500", dispatched: false, status: 500 })
      expect(seen).toEqual([
        { method: "POST", contentType: "application/json", body: JSON.stringify(event) },
        { method: "POST", contentType: "application/json", body: JSON.stringify(event) },
      ])
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

describe("#given nextModel pure chain lookup", () => {
  test("#when current is mid-chain, last, unknown, or chain empty #then next follows chain rules", () => {
    // given / when / then
    expect(nextModel(["model-a", "model-b", "model-c"], "model-a")).toBe("model-b")
    expect(nextModel(["model-a", "model-b", "model-c"], "model-b")).toBe("model-c")
    expect(nextModel(["model-a", "model-b"], "model-b")).toBeUndefined()
    expect(nextModel([], "model-a")).toBeUndefined()
    expect(nextModel(["model-a", "model-b"], "model-unknown")).toBe("model-a")
  })
})

describe("#given fallback event hook on session.error", () => {
  test("#when session.error arrives mid-chain #then a switch to the next model is recorded", async () => {
    // given
    const services = new Map<string, unknown>()
    const reg = await createFallbackFeature().init(makeCtx({ chains: { anthropic: ["model-a", "model-b", "model-c"] } }, services))
    // when
    await eventHandlerOf(reg)({ event: { type: "session.error", sessionID: "ses-1", properties: { providerID: "anthropic", modelID: "model-a" } } })
    // then
    expect(services.get("fallback.switches")).toEqual([
      { providerID: "anthropic", fromModelID: "model-a", toModelID: "model-b", sessionID: "ses-1" },
    ])
  })

  test("#when a model-switcher service is registered #then it is called with the switch", async () => {
    // given
    const calls: SwitchModelInput[] = []
    const services = new Map<string, unknown>([["model-switcher", { switchModel: async (input: SwitchModelInput) => { calls.push(input) } }]])
    const reg = await createFallbackFeature().init(makeCtx({ chains: { anthropic: ["model-a", "model-b"] } }, services))
    // when
    await eventHandlerOf(reg)({ event: { type: "session.error", properties: { providerID: "anthropic", modelID: "model-a" } } })
    // then
    expect(calls).toEqual([{ providerID: "anthropic", fromModelID: "model-a", toModelID: "model-b" }])
    expect(services.get("fallback.switches")).toHaveLength(1)
  })

  test("#when not session.error or chain exhausted #then no switch is recorded", async () => {
    // given
    const services = new Map<string, unknown>()
    const reg = await createFallbackFeature().init(makeCtx({ chains: { anthropic: ["model-a", "model-b"] } }, services))
    const handler = eventHandlerOf(reg)
    // when
    await handler({ event: { type: "session.idle", properties: { providerID: "anthropic", modelID: "model-a" } } })
    await handler({ event: { type: "session.error", properties: { providerID: "anthropic", modelID: "model-b" } } })
    // then
    expect(services.get("fallback.switches")).toEqual([])
  })
})

describe("#given real isolated spawn", () => {
  test("#when isolated_spawn runs a command #then it executes inside the workspace, honestly reported", async () => {
    // given
    const reg = await createIsolationFeature().init(makeCtx({}))
    // when
    const withPrompt = await toolOf(reg, "isolated_spawn").execute({ prompt: "echo hello" }, toolCtx) as Record<string, unknown>
    const withoutPrompt = await toolOf(reg, "isolated_spawn").execute({}, toolCtx) as Record<string, unknown>
    // then
    expect(withPrompt["ok"]).toBe(true)
    expect(String(withPrompt["stdout"] ?? "")).toContain("hello")
    expect(withPrompt["isolationLevel"]).toBe("workspace+env")
    expect(typeof withPrompt["workspace"]).toBe("string")
    expect(String(withoutPrompt["error"] ?? "")).toContain("missing")
  })
})

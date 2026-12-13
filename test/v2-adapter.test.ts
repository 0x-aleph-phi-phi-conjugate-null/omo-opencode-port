// given / when / then
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { clientFromV2, createV2PluginDef, type V2Context } from "../src/kernel/v2-adapter.ts"
import { MicroFeatureRegistry } from "../src/kernel/composer.ts"
import { defineFeature, type MicroFeature } from "../src/kernel/micro-feature.ts"
import { createRegistry } from "../src/index.ts"
import pluginDefault from "../src/index.ts"
import { createKibitzerFeature, KibitzerQueue } from "../src/features/kibitzer.ts"
import { createMemoryFeature, type MemoryEnginePort, type MemoryRecord } from "../src/features/memory.ts"
import { createRulesInjectorFeature } from "../src/features/rules-comment.ts"
import { createGoalFeature } from "../src/features/goal-boulder.ts"

interface FakeEditorTool { name: string; description: string; execute: (i: unknown, c: never) => Promise<{ content: Array<{ type: string; text: string }> }> }

function fakeCtx(): { ctx: V2Context; tools: FakeEditorTool[]; agents: string[]; commands: string[] } {
  const tools: FakeEditorTool[] = []
  const agents: string[] = []
  const commands: string[] = []
  const ctx: V2Context = {
    location: { directory: "/tmp" },
    options: {},
    session: { prompt: async () => ({}) },
    tool: {
      async transform(cb) {
        cb({
          namespace() {},
          add(t) { tools.push(t as unknown as FakeEditorTool) },
        })
        return { dispose() {} }
      },
    },
    agent: {
      async transform(cb) {
        cb({ update(id) { agents.push(id) } })
        return { dispose() {} }
      },
    },
    command: {
      async transform(cb) {
        cb({ add(d) { commands.push(d.name) } })
        return { dispose() {} }
      },
    },
  }
  return { ctx, tools, agents, commands }
}

describe("V2 adapter", () => {
  test("#given fake V2 ctx #when setup #then census tools register and execute returns text content", async () => {
    // given
    const { ctx, tools, agents, commands } = fakeCtx()
    const announced: string[] = []
    const def = createV2PluginDef({ id: "omo-opencode-port", registry: createRegistry(), announce: (m) => announced.push(m) })
    // when
    const cleanup = await def.setup(ctx)
    // then
    const names = tools.map((t) => t.name)
    for (const expected of ["task_create", "workflow", "ulw_loop", "memory_remember", "computer_status", "doctor"]) {
      expect(names).toContain(expected)
    }
    const taskCreate = tools.find((t) => t.name === "task_create")!
    const out = await taskCreate.execute({ title: "smoke", prompt: "hi" }, { sessionID: "ses-1", agent: "sisyphus" } as never)
    expect(out.content[0]?.type).toBe("text")
    expect(out.content[0]?.text).toContain("smoke")
    expect(agents.length).toBeGreaterThan(0)
    expect(commands.length).toBeGreaterThan(0)
    expect(announced.join(" ")).toContain("tools")
    await cleanup()
  })

  test("#then default export carries id + setup + server (dual form)", () => {
    const d = pluginDefault as unknown as Record<string, unknown>
    expect(d["id"]).toBe("omo-opencode-port")
    expect(typeof d["setup"]).toBe("function")
    expect(typeof d["server"]).toBe("function")
  })

  test("#given features registering doriterm+lsp mcps and a host ctx.mcp editor #when setup #then editor.set receives both entries (later feature wins collisions)", async () => {
    // given
    const doritermEntry = {
      type: "local",
      command: ["bun", "run", "/pkg/dist/doriterm-server.js"],
      tools: { doriterm_term: { description: "terminal ops" } },
    }
    const lspEntry = { type: "local", command: ["bunx", "@oh-my-opencode/lsp-tools-mcp"] }
    const overrideEntry = { type: "local", command: ["bun", "run", "/override.js"] }
    const first = defineFeature<Record<string, unknown>>({
      name: "first-mcp", apiVersion: 1,
      init: () => ({ mcps: { doriterm: doritermEntry, lsp: lspEntry } }),
    })
    const second = defineFeature<Record<string, unknown>>({
      name: "second-mcp", apiVersion: 1,
      init: () => ({ mcps: { doriterm: overrideEntry } }),
    })
    const setCalls: Array<[string, unknown]> = []
    const ctx: V2Context = {
      location: { directory: "/tmp" },
      options: {},
      tool: {
        async transform(cb) {
          cb({ namespace() {}, add() {} })
          return { dispose() {} }
        },
      },
      mcp: {
        async transform(cb) {
          cb({
            set(name, config) { setCalls.push([name, config]) },
          })
          return { dispose() {} }
        },
      },
    }
    const def = createV2PluginDef({
      id: "omo-opencode-port",
      registry: new MicroFeatureRegistry([first, second]),
      announce: () => {},
    })
    // when
    const cleanup = await def.setup(ctx)
    // then
    expect(setCalls.map(([name]) => name).sort()).toEqual(["doriterm", "lsp"])
    const byName = new Map(setCalls)
    expect(byName.get("doriterm")).toBe(overrideEntry)
    expect(byName.get("lsp")).toBe(lspEntry)
    await cleanup()
  })

  test("#given a host ctx.mcp editor whose set throws for one def #when setup #then setup still resolves and the remaining defs register", async () => {
    // given
    const badEntry = { type: "local", command: ["bun", "run", "/bad.js"] }
    const goodEntry = { type: "local", command: ["bunx", "@oh-my-opencode/lsp-tools-mcp"] }
    const feature = defineFeature<Record<string, unknown>>({
      name: "mixed-mcp", apiVersion: 1,
      init: () => ({ mcps: { doriterm: badEntry, lsp: goodEntry } }),
    })
    const setCalls: Array<[string, unknown]> = []
    const ctx: V2Context = {
      location: { directory: "/tmp" },
      options: {},
      tool: {
        async transform(cb) {
          cb({ namespace() {}, add() {} })
          return { dispose() {} }
        },
      },
      mcp: {
        async transform(cb) {
          cb({
            set(name, config) {
              if (name === "doriterm") throw new Error("editor rejects doriterm")
              setCalls.push([name, config])
            },
          })
          return { dispose() {} }
        },
      },
    }
    const def = createV2PluginDef({
      id: "omo-opencode-port",
      registry: new MicroFeatureRegistry([feature]),
      announce: () => {},
    })
    // when
    const cleanup = await def.setup(ctx)
    // then
    expect(setCalls).toEqual([["lsp", goodEntry]])
    await cleanup()
  })
})

interface RichSessionCalls {
  create: Array<Record<string, unknown>>
  prompt: Array<Record<string, unknown>>
  synthetic: Array<Record<string, unknown>>
  context: Array<Record<string, unknown>>
  update: Array<Record<string, unknown>>
  switchModel: Array<Record<string, unknown>>
  interrupt: Array<Record<string, unknown>>
  remove: Array<Record<string, unknown>>
  list: number
}

// Fake V2 host session domain with the real 2.5.1 flat shapes: create returns
// a SessionInfo, prompt/synthetic record the delivered text per child
// session, context returns SessionMessageInfo records for that child.
function richSession(): { session: Record<string, unknown>; calls: RichSessionCalls } {
  const calls: RichSessionCalls = { create: [], prompt: [], synthetic: [], context: [], update: [], switchModel: [], interrupt: [], remove: [], list: 0 }
  const delivered = new Map<string, string>()
  let seq = 0
  const session: Record<string, unknown> = {
    create: async (input: Record<string, unknown>) => {
      calls.create.push(input)
      seq += 1
      return { id: `child-${seq}`, title: typeof input["title"] === "string" ? input["title"] : undefined }
    },
    prompt: async (input: Record<string, unknown>) => {
      calls.prompt.push(input)
      if (typeof input["sessionID"] === "string" && typeof input["text"] === "string") delivered.set(input["sessionID"], input["text"])
      return { id: "msg-1", type: "user" }
    },
    synthetic: async (input: Record<string, unknown>) => {
      calls.synthetic.push(input)
      if (typeof input["sessionID"] === "string" && typeof input["text"] === "string") delivered.set(input["sessionID"], input["text"])
      return { id: "msg-2", type: "synthetic" }
    },
    context: async (input: Record<string, unknown>) => {
      calls.context.push(input)
      const text = typeof input["sessionID"] === "string" ? delivered.get(input["sessionID"]) : undefined
      const user = { id: "u1", type: "user", text: text ?? "", time: { created: 1 } }
      if (text === undefined) return [user]
      return [
        user,
        { id: "a1", type: "assistant", finish: "stop", time: { created: 2, completed: 3 }, content: [{ type: "text", text: `ran:${text}` }] },
      ]
    },
    list: async () => {
      calls.list += 1
      return { data: [{ id: "child-1", title: "listed" }], cursor: {} }
    },
    get: async (input: Record<string, unknown>) => ({ id: input["sessionID"] }),
    update: async (input: Record<string, unknown>) => { calls.update.push(input); return undefined },
    switchModel: async (input: Record<string, unknown>) => { calls.switchModel.push(input); return undefined },
    interrupt: async (input: Record<string, unknown>) => { calls.interrupt.push(input); return { interrupted: true } },
    remove: async (input: Record<string, unknown>) => { calls.remove.push(input); return undefined },
  }
  return { session, calls }
}

function richCtx(session: Record<string, unknown>): { ctx: V2Context; tools: FakeEditorTool[] } {
  const tools: FakeEditorTool[] = []
  const ctx: V2Context = {
    location: { directory: "/tmp" },
    options: {},
    session: session as V2Context["session"],
    tool: {
      async transform(cb) {
        cb({ namespace() {}, add(t) { tools.push(t as unknown as FakeEditorTool) } })
        return { dispose() {} }
      },
    },
    agent: { async transform(cb) { cb({ update() {} }); return { dispose() {} } } },
    command: { async transform(cb) { cb({ add() {} }); return { dispose() {} } } },
  }
  return { ctx, tools }
}

async function runTool(tools: FakeEditorTool[], name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const tool = tools.find((t) => t.name === name)!
  const out = await tool.execute(args, { sessionID: "ses-parent", agent: "sisyphus" } as never)
  return JSON.parse(out.content[0]?.text ?? "{}") as Record<string, unknown>
}

// Poll on the terminal-status signal only (the ledger execution itself polls
// with its own 250ms interval); the deadline fails the test instead of
// hanging when execution never settles.
async function waitForTerminalTask(tools: FakeEditorTool[], id: string): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 8000
  for (;;) {
    const out = await runTool(tools, "task_output", { id })
    if (out["status"] === "completed" || out["status"] === "failed" || out["status"] === "cancelled") return out
    if (Date.now() > deadline) throw new Error(`task ${id} never reached a terminal status (last=${String(out["status"])})`)
    await new Promise<void>((resolve) => { setTimeout(resolve, 10) })
  }
}

describe("clientFromV2 forwarding", () => {
  test("#given a rich V2 session domain #when the V1 client is built over it #then every method forwards with the flat V2 shapes", async () => {
    // given
    const { session, calls } = richSession()
    const client = clientFromV2({ session } as unknown as V2Context)
    // when / then: create {body:{title}} -> session.create({title})
    const created = await client.session.create!({ body: { title: "workflow-dag: Alpha" } }) as Record<string, unknown>
    expect(created["id"]).toBe("child-1")
    expect(calls.create).toEqual([{ title: "workflow-dag: Alpha" }])
    // promptAsync noReply (PromptGate) -> synthetic {sessionID, text, resume:true}
    await client.session.promptAsync({ path: { id: "child-1" }, body: { noReply: true, parts: [{ type: "text", text: "do alpha" }] } })
    expect(calls.synthetic).toHaveLength(1)
    expect(calls.synthetic[0]).toMatchObject({ sessionID: "child-1", text: "do alpha", resume: true })
    expect(calls.prompt).toHaveLength(0)
    // promptAsync without noReply -> prompt {sessionID, text} (parts extracted)
    await client.session.promptAsync({ path: { id: "child-1" }, body: { parts: [{ type: "text", text: "second" }] } })
    expect(calls.prompt).toEqual([{ sessionID: "child-1", text: "second" }])
    // messages -> session.context translated to V1 {info, parts} shape
    const msgs = await client.session.messages({ path: { id: "child-1" } }) as { data: Array<Record<string, unknown>> }
    const assistant = msgs.data.find((m) => (m["info"] as Record<string, unknown>)?.["role"] === "assistant")
    expect(assistant).toBeDefined()
    expect((assistant!["info"] as Record<string, unknown>)["finish"]).toBe("stop")
    expect(assistant!["parts"]).toEqual([{ type: "text", text: "ran:second" }])
    // update with body.model -> switchModel {sessionID, model:{providerID,id}}
    await client.session.update!({ path: { id: "child-1" }, body: { model: "openrouter/meta/muse-ember-1.1:free" } })
    expect(calls.switchModel).toEqual([{ sessionID: "child-1", model: { providerID: "openrouter", id: "meta/muse-ember-1.1:free" } }])
    expect(calls.update).toHaveLength(0)
    // abort -> interrupt {sessionID}
    await client.session.abort({ path: { id: "child-1" } })
    expect(calls.interrupt).toEqual([{ sessionID: "child-1" }])
  })

  test("#given a V2 session domain without create/context #when messages/create are called #then explicit not-provided errors, never empty-success stubs", async () => {
    // given
    const client = clientFromV2({ session: { prompt: async () => ({}) } } as unknown as V2Context)
    // when / then
    await expect(client.session.create!({ body: { title: "x" } })).rejects.toThrow("does not provide session.create")
    await expect(client.session.messages({ path: { id: "s1" } })).rejects.toThrow("no session message list")
    await expect(client.session.abort({ path: { id: "s1" } })).rejects.toThrow("does not provide session.interrupt")
  })
})

describe("V2 setup dual composition (server+setup entry simulation)", () => {
  test("#given two independent V2 setups in one process #when each executes task_create then workflow #then both complete through their own ledger+runner+child transport, sessions created once per execution", async () => {
    // given: two compositions, each with its own services map and rich host
    const firstHost = richSession()
    const first = richCtx(firstHost.session)
    const firstCleanup = await createV2PluginDef({ id: "omo-opencode-port", registry: createRegistry(), announce: () => undefined }).setup(first.ctx)
    try {
      // when: task_create executes for real through the ledger
      const createdTask = await runTool(first.tools, "task_create", { title: "diag", prompt: "Reply with exactly DIAGOK" })
      expect(createdTask["id"]).toBe("task-1")
      const taskOut = await waitForTerminalTask(first.tools, "task-1")
      // then: ledger execution reached a real child session via the default runner
      expect(taskOut["status"]).toBe("completed")
      expect(String(taskOut["result"])).toContain("DIAGOK")
      // when: workflow start on the same composition
      const started = await runTool(first.tools, "workflow", {
        action: "start", workflowId: "diag-chain", maxConcurrent: 1,
        nodes: [{ id: "a", prompt: "Reply with exactly NODEOK" }],
      })
      const counts = (started["snapshot"] as Record<string, unknown>)["counts"] as Record<string, unknown>
      // then: node completed, and the ledger<->runner re-entrancy guard kept
      // child creation at exactly one session per execution (no regress loop)
      expect(counts).toMatchObject({ completed: 1, failed: 0, pending: 0 })
      expect(firstHost.calls.create).toHaveLength(2)
      // both children link back to the requesting (parent) session:
      // the diag task via task_create's tool ctx, the workflow node via
      // the parentSessionID threaded through the ledger create.
      expect(firstHost.calls.create[0]).toMatchObject({ title: "workflow-dag: diag", parentID: "ses-parent" })
      expect(firstHost.calls.create[1]).toMatchObject({ title: "workflow-dag: a", parentID: "ses-parent" })
      expect(firstHost.calls.synthetic.length + firstHost.calls.prompt.length).toBe(2)
    } finally {
      await firstCleanup()
    }
    // given: a second, independent setup in the same process (dual entry)
    const secondHost = richSession()
    const second = richCtx(secondHost.session)
    const secondCleanup = await createV2PluginDef({ id: "omo-opencode-port", registry: createRegistry(), announce: () => undefined }).setup(second.ctx)
    try {
      const started2 = await runTool(second.tools, "workflow", {
        action: "start", workflowId: "diag-chain-2", maxConcurrent: 1,
        nodes: [{ id: "a", prompt: "Reply with exactly NODEOK" }],
      })
      const counts2 = (started2["snapshot"] as Record<string, unknown>)["counts"] as Record<string, unknown>
      expect(counts2).toMatchObject({ completed: 1, failed: 0 })
      expect(secondHost.calls.create).toHaveLength(1)
      expect(firstHost.calls.create).toHaveLength(2)
    } finally {
      await secondCleanup()
    }
  })
})

// ---- V2 event bridge: session.idle goal resume ----
// Controllable subscribe iterable: values are pushed by the test AFTER the
// waiter is registered (subscribe-before-trigger). Every await races an
// explicit timeout that fails the test; no fixed sleeps synchronize anything.
function eventQueue(): { iterable: AsyncIterable<unknown>; push(value: unknown): void; finish(): void } {
  const buffered: unknown[] = []
  let waiter: ((step: IteratorResult<unknown>) => void) | undefined
  let finished = false
  const finish = (): void => {
    finished = true
    const pending = waiter
    waiter = undefined
    pending?.({ value: undefined, done: true })
  }
  const iterable: AsyncIterable<unknown> = {
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<unknown>> {
          const value = buffered.shift()
          if (value !== undefined) return Promise.resolve({ value, done: false })
          if (finished) return Promise.resolve({ value: undefined, done: true })
          return new Promise((resolve) => { waiter = resolve })
        },
        return(): Promise<IteratorResult<unknown>> {
          finish()
          return Promise.resolve({ value: undefined, done: true })
        },
      }
    },
  }
  return {
    iterable,
    push(value: unknown): void {
      const pending = waiter
      if (pending) {
        waiter = undefined
        pending({ value, done: false })
      } else {
        buffered.push(value)
      }
    },
    finish,
  }
}

interface SignalQueue<T> {
  all: T[]
  push(value: T): void
  waitFor(predicate: (value: T) => boolean): Promise<T>
}

function signalQueue<T>(): SignalQueue<T> {
  const all: T[] = []
  const waiters: Array<{ predicate: (value: T) => boolean; resolve: (value: T) => void }> = []
  return {
    all,
    push(value: T): void {
      all.push(value)
      for (let i = waiters.length - 1; i >= 0; i--) {
        const waiter = waiters[i]!
        if (waiter.predicate(value)) {
          waiters.splice(i, 1)
          waiter.resolve(value)
        }
      }
    },
    waitFor(predicate: (value: T) => boolean): Promise<T> {
      const found = all.find(predicate)
      if (found !== undefined) return Promise.resolve(found)
      return new Promise((resolve) => { waiters.push({ predicate, resolve }) })
    },
  }
}

function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), 5000)
  })
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer) })
}

function eventProbeFeature(seen: SignalQueue<unknown>): MicroFeature {
  return defineFeature<Record<string, unknown>>({
    name: "test-event-probe",
    apiVersion: 1,
    init: () => ({
      hooks: [
        {
          slot: "event",
          mode: "open" as const,
          handler: (async (...args: unknown[]) => { seen.push(args[0]) }) as (...args: never[]) => unknown,
        },
      ],
    }),
  })
}

interface GoalBridgeFake {
  ctx: V2Context
  tools: FakeEditorTool[]
  syntheticCalls: Array<Record<string, unknown>>
  syntheticSeen: SignalQueue<Record<string, unknown>>
  eventsSeen: SignalQueue<unknown>
  queue: ReturnType<typeof eventQueue>
  announced: string[]
  sessionHooks: Map<string, (input: Record<string, unknown>) => Promise<void>>
}

function goalBridgeCtx(): GoalBridgeFake {
  const queue = eventQueue()
  const tools: FakeEditorTool[] = []
  const syntheticCalls: Array<Record<string, unknown>> = []
  const syntheticSeen = signalQueue<Record<string, unknown>>()
  const eventsSeen = signalQueue<unknown>()
  const announced: string[] = []
  const sessionHooks = new Map<string, (input: Record<string, unknown>) => Promise<void>>()
  const ctx: V2Context = {
    location: { directory: "/tmp" },
    options: {},
    session: {
      prompt: async () => ({}),
      synthetic: async (input: Record<string, unknown>) => {
        syntheticCalls.push(input)
        syntheticSeen.push(input)
        return {}
      },
      hook: async (name: string, cb: (input: Record<string, unknown>) => Promise<void>) => {
        sessionHooks.set(name, cb)
        return { dispose() {} }
      },
    },
    tool: {
      async transform(cb) {
        cb({ namespace() {}, add(t) { tools.push(t as unknown as FakeEditorTool) } })
        return { dispose() {} }
      },
    },
    event: {
      subscribe: () => queue.iterable,
    },
  }
  return { ctx, tools, syntheticCalls, syntheticSeen, eventsSeen, queue, announced, sessionHooks }
}

async function runBridgeTool(tools: FakeEditorTool[], name: string, args: Record<string, unknown>, sessionID: string): Promise<Record<string, unknown>> {
  const tool = tools.find((t) => t.name === name)!
  const out = await tool.execute(args, { sessionID, agent: "sisyphus" } as never)
  return JSON.parse(out.content[0]?.text ?? "{}") as Record<string, unknown>
}

function seenEventType(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined
  const event = (value as Record<string, unknown>)["event"]
  return event && typeof event === "object" && typeof (event as Record<string, unknown>)["type"] === "string"
    ? (event as Record<string, unknown>)["type"] as string
    : undefined
}

describe("V2 event bridge (session.idle goal resume)", () => {
  test("#given an active goal and a host event subscription #when a native V2 session.idle event (data.sessionID) is yielded #then one synthetic goal-resume dispatches and a second idle for the same goal state dispatches none", async () => {
    // given
    const fake = goalBridgeCtx()
    const def = createV2PluginDef({
      id: "omo-opencode-port",
      registry: new MicroFeatureRegistry([createGoalFeature(), eventProbeFeature(fake.eventsSeen)]),
      announce: (m) => fake.announced.push(m),
      options: {},
      durableConfig: {},
    })
    const cleanup = await def.setup(fake.ctx)
    try {
      expect(fake.announced.join(" ")).toContain("bridged hooks (event)")
      const created = await runBridgeTool(fake.tools, "create_goal", { objective: "Say TWO then stop", id: "g1" }, "ses-1")
      expect(created["status"]).toBe("active")
      // when the native V2 idle event arrives (waiter registered first)
      const dispatched = withTimeout(fake.syntheticSeen.waitFor(() => true), "synthetic goal-resume dispatch")
      fake.queue.push({ id: "evt-1", created: 1, type: "session.idle", data: { sessionID: "ses-1" } })
      const first = await dispatched
      // then exactly one synthetic resume:true dispatch carries the goal text
      expect(fake.syntheticCalls).toHaveLength(1)
      expect(first["sessionID"]).toBe("ses-1")
      expect(first["resume"]).toBe(true)
      expect(String(first["text"])).toContain("Goal resume (g1, status=active)")
      expect(String(first["text"])).toContain("Say TWO then stop")
      // when a second idle for the unchanged goal state arrives, followed by a
      // sentinel the probe (registered after the goal handler) observes only
      // after the goal handler settled the idle
      const sentinel = withTimeout(
        fake.eventsSeen.waitFor((v) => seenEventType(v) === "session.updated"),
        "probe observing the sentinel event",
      )
      fake.queue.push({ id: "evt-2", created: 2, type: "session.idle", data: { sessionID: "ses-1" } })
      fake.queue.push({ type: "session.updated", data: { sessionID: "ses-1" } })
      await sentinel
      // then still exactly one dispatch
      expect(fake.syntheticCalls).toHaveLength(1)
    } finally {
      await cleanup()
    }
  })

  test("#given a paused then completed goal #when idle events arrive #then no resume dispatches for either, and unpausing re-arms dispatch", async () => {
    // given
    const fake = goalBridgeCtx()
    const def = createV2PluginDef({
      id: "omo-opencode-port",
      registry: new MicroFeatureRegistry([createGoalFeature(), eventProbeFeature(fake.eventsSeen)]),
      announce: () => undefined,
      options: {},
      durableConfig: {},
    })
    const cleanup = await def.setup(fake.ctx)
    try {
      await runBridgeTool(fake.tools, "create_goal", { objective: "Paused probe", id: "g2" }, "ses-2")
      await runBridgeTool(fake.tools, "update_goal", { status: "paused" }, "ses-2")
      // when an idle arrives for the paused goal, followed by a sentinel
      const sentinel1 = withTimeout(
        fake.eventsSeen.waitFor((v) => seenEventType(v) === "session.updated"),
        "probe observing the sentinel after paused idle",
      )
      fake.queue.push({ type: "session.idle", data: { sessionID: "ses-2" } })
      fake.queue.push({ type: "session.updated", data: { sessionID: "ses-2" } })
      await sentinel1
      // then paused suspends continuation
      expect(fake.syntheticCalls).toHaveLength(0)
      // when the goal is unpaused and idle arrives again
      await runBridgeTool(fake.tools, "update_goal", { status: "active" }, "ses-2")
      const dispatched = withTimeout(fake.syntheticSeen.waitFor(() => true), "synthetic dispatch after unpause")
      fake.queue.push({ type: "session.idle", data: { sessionID: "ses-2" } })
      await dispatched
      // then the new goal state resumed exactly once
      expect(fake.syntheticCalls).toHaveLength(1)
      expect(String(fake.syntheticCalls[0]?.["text"])).toContain("status=active")
      // when the goal completes and idle arrives again, followed by a sentinel
      await runBridgeTool(fake.tools, "update_goal", { status: "complete" }, "ses-2")
      const sentinel2 = withTimeout(
        fake.eventsSeen.waitFor(
          (v) => seenEventType(v) === "session.updated" && fake.eventsSeen.all.filter((x) => seenEventType(x) === "session.updated").length >= 2,
        ),
        "probe observing the second sentinel after completed idle",
      )
      fake.queue.push({ type: "session.idle", data: { sessionID: "ses-2" } })
      fake.queue.push({ type: "session.updated", data: { sessionID: "ses-2" } })
      await sentinel2
      // then completed goals never resume
      expect(fake.syntheticCalls).toHaveLength(1)
    } finally {
      await cleanup()
    }
  })

  test("#given a host event subscription #when V1-shaped, V2-shaped, enveloped and non-record events are yielded #then handlers see properties-aliased V2 payloads and unchanged V1 or odd shapes", async () => {
    // given
    const fake = goalBridgeCtx()
    const def = createV2PluginDef({
      id: "omo-opencode-port",
      registry: new MicroFeatureRegistry([eventProbeFeature(fake.eventsSeen)]),
      announce: (m) => fake.announced.push(m),
      options: {},
      durableConfig: {},
    })
    const cleanup = await def.setup(fake.ctx)
    try {
      const v1 = { type: "session.error", properties: { providerID: "prov", modelID: "a", sessionID: "ses-9" } }
      const waitV1 = withTimeout(
        fake.eventsSeen.waitFor((v) => seenEventType(v) === "session.error"),
        "probe observing the V1-shaped event",
      )
      fake.queue.push(v1)
      const seenV1 = await waitV1 as { event: Record<string, unknown> }
      // then the V1 shape passes through with no added fields
      expect(seenV1.event).toEqual(v1)
      const waitIdle = withTimeout(
        fake.eventsSeen.waitFor((v) => seenEventType(v) === "session.idle"),
        "probe observing the V2-shaped idle event",
      )
      fake.queue.push({ id: "evt-9", created: 9, type: "session.idle", data: { sessionID: "ses-9" } })
      const seenIdle = await waitIdle as { event: Record<string, unknown> }
      // then data is aliased as properties and original fields are kept
      expect(seenIdle.event).toEqual({
        id: "evt-9",
        created: 9,
        type: "session.idle",
        data: { sessionID: "ses-9" },
        properties: { sessionID: "ses-9" },
      })
      const waitEnveloped = withTimeout(
        fake.eventsSeen.waitFor((v) => seenEventType(v) === "session.synthetic"),
        "probe observing the enveloped event",
      )
      fake.queue.push({ event: { type: "session.synthetic", data: { sessionID: "ses-9" } } })
      const seenEnveloped = await waitEnveloped as { event: Record<string, unknown> }
      // then the host envelope unwraps and the inner payload is aliased the same way
      expect(seenEnveloped.event).toEqual({
        type: "session.synthetic",
        data: { sessionID: "ses-9" },
        properties: { sessionID: "ses-9" },
      })
      const waitOdd = withTimeout(
        fake.eventsSeen.waitFor((v) => (v as { event?: unknown })?.event === "ping"),
        "probe observing the non-record event",
      )
      fake.queue.push("ping")
      const seenOdd = await waitOdd as { event: unknown }
      // then a non-record payload forwards unchanged
      expect(seenOdd.event).toBe("ping")
    } finally {
      await cleanup()
    }
  })

  test("#given a host ctx without event.subscribe (or one that throws) #when setup runs #then setup and cleanup still succeed and tools still work", async () => {
    // given: no event domain at all
    const fake = goalBridgeCtx()
    const ctxWithoutEvent: V2Context = { ...fake.ctx, event: undefined }
    const def = createV2PluginDef({
      id: "omo-opencode-port",
      registry: new MicroFeatureRegistry([createGoalFeature(), eventProbeFeature(fake.eventsSeen)]),
      announce: (m) => fake.announced.push(m),
      options: {},
      durableConfig: {},
    })
    // when
    const cleanup = await def.setup(ctxWithoutEvent)
    // then
    expect(fake.announced.join(" ")).not.toContain("(event)")
    const created = await runBridgeTool(fake.tools, "create_goal", { objective: "No events here", id: "g3" }, "ses-3")
    expect(created["status"]).toBe("active")
    await cleanup()
    // given: a subscribe that throws
    const throwing = goalBridgeCtx()
    throwing.ctx.event = {
      subscribe: () => { throw new Error("subscribe unavailable") },
    }
    const def2 = createV2PluginDef({
      id: "omo-opencode-port",
      registry: new MicroFeatureRegistry([createGoalFeature(), eventProbeFeature(throwing.eventsSeen)]),
      announce: (m) => throwing.announced.push(m),
      options: {},
      durableConfig: {},
    })
    // when
    const cleanup2 = await def2.setup(throwing.ctx)
    // then
    expect(throwing.announced.join(" ")).not.toContain("(event)")
    await cleanup2()
  })

  test("#given an active goal and a host experimental.idle hook #when the hook fires (the delivery path the host actually emits) #then one synthetic goal-resume dispatches, a repeat fire for the same state dispatches none, own pending background work defers, and a paused goal never dispatches", async () => {
    // given
    const fake = goalBridgeCtx()
    const def = createV2PluginDef({
      id: "omo-opencode-port",
      registry: new MicroFeatureRegistry([createGoalFeature(), eventProbeFeature(fake.eventsSeen)]),
      announce: (m) => fake.announced.push(m),
      options: {},
      durableConfig: {},
    })
    const cleanup = await def.setup(fake.ctx)
    try {
      const fireIdle = fake.sessionHooks.get("experimental.idle")
      if (!fireIdle) throw new Error("experimental.idle hook was not registered")
      // the fold-in rides the single counted event bridge
      expect(fake.announced.join(" ")).toContain("1 bridged hooks (event)")
      await runBridgeTool(fake.tools, "create_goal", { objective: "Idle hook probe", id: "g4" }, "ses-4")
      // when the session's own background work is still pending
      await fireIdle({ sessionID: "ses-4", background: [{ kind: "subagent", sessionID: "ses-4", childSessionID: "ses-child", agent: "sisyphus", description: "worker" }] })
      // then dispatch is deferred (the hook re-runs when the work finishes)
      expect(fake.syntheticCalls).toHaveLength(0)
      // when idle with only a descendant's background work listed
      await fireIdle({ sessionID: "ses-4", background: [{ kind: "shell", sessionID: "ses-child", shellID: "sh-1", command: "ls" }] })
      // then the resume dispatches once through the gate as a synthetic
      expect(fake.syntheticCalls).toHaveLength(1)
      expect(fake.syntheticCalls[0]).toMatchObject({ sessionID: "ses-4", resume: true })
      expect(String(fake.syntheticCalls[0]?.["text"])).toContain("Goal resume (g4, status=active)")
      // when the hook fires again for the unchanged goal state
      await fireIdle({ sessionID: "ses-4", background: [] })
      // then the per-state claim dedupes the repeat
      expect(fake.syntheticCalls).toHaveLength(1)
      // when the goal pauses and idle fires again
      await runBridgeTool(fake.tools, "update_goal", { status: "paused" }, "ses-4")
      await fireIdle({ sessionID: "ses-4", background: [] })
      // then paused suspends continuation on this path too
      expect(fake.syntheticCalls).toHaveLength(1)
    } finally {
      await cleanup()
    }
  })
})

// ---- V2 context delivery under the typed host contract ----
// @opencode/plugin 2.5.1 dist/promise/registration.d.ts: ModelHooks callback
// is (input) => Promise<void> | void, so the host below discards any return
// value and reads the SAME input object after the callback: system texts
// from input.system (Array<{type:"text",text}>) and message texts from
// input.messages[].content (role+content[]), per dist/promise/session.d.ts
// SessionContext. The fake host mirrors that consumption exactly.
type TypedHookCb = (input: Record<string, unknown>) => Promise<unknown>

interface TypedFake {
  ctx: V2Context
  tools: FakeEditorTool[]
  hooks: Map<string, TypedHookCb>
}

function typedFakeCtx(): TypedFake {
  const tools: FakeEditorTool[] = []
  const hooks = new Map<string, TypedHookCb>()
  const ctx: V2Context = {
    location: { directory: "/tmp" },
    options: {},
    session: {
      prompt: async () => ({}),
      hook: async (name: string, cb: TypedHookCb) => {
        hooks.set(name, cb)
        return { dispose() {} }
      },
    },
    tool: {
      async transform(cb) {
        cb({ namespace() {}, add(t) { tools.push(t as unknown as FakeEditorTool) } })
        return { dispose() {} }
      },
    },
  }
  return { ctx, tools, hooks }
}

function typedContextInput(sessionID: string): Record<string, unknown> {
  return {
    sessionID,
    agent: "sisyphus",
    model: { providerID: "test", id: "m1" },
    system: [{ type: "text", text: "BASE SYSTEM" }],
    messages: [{ id: "u1", role: "user", content: [{ type: "text", text: "working" }] }],
    options: {},
    tools: {},
  }
}

function hostSystemTexts(input: Record<string, unknown>): string[] {
  const sys = input["system"]
  if (!Array.isArray(sys)) return []
  return sys.map((p) => (p && typeof p === "object" && typeof (p as Record<string, unknown>)["text"] === "string" ? (p as Record<string, unknown>)["text"] as string : String(p)))
}

function hostMessageTexts(input: Record<string, unknown>): string[] {
  const msgs = input["messages"]
  if (!Array.isArray(msgs)) return []
  const out: string[] = []
  for (const m of msgs) {
    if (!m || typeof m !== "object") continue
    const content = (m as Record<string, unknown>)["content"]
    if (!Array.isArray(content)) continue
    for (const p of content) {
      if (p && typeof p === "object" && typeof (p as Record<string, unknown>)["text"] === "string") out.push((p as Record<string, unknown>)["text"] as string)
    }
  }
  return out
}

async function setupTyped(
  fake: TypedFake,
  features: unknown[],
  extra: { options?: Record<string, unknown>; durableConfig?: Record<string, unknown> } = {},
): Promise<() => Promise<void>> {
  const def = createV2PluginDef({
    id: "omo-opencode-port",
    registry: new MicroFeatureRegistry(features as never[]),
    announce: () => undefined,
    options: extra.options ?? {},
    durableConfig: extra.durableConfig ?? {},
  })
  return def.setup(fake.ctx)
}

function typedMemoryEngine(seedText: string): MemoryEnginePort {
  const records: MemoryRecord[] = [{ id: "mem-seed-1", text: seedText, tags: [], createdAt: "2026-01-01T00:00:00.000Z" }]
  return {
    async remember() { return { id: "mem-x" } },
    async search() { return [] },
    async list() { return [...records] },
    async recall() { return null },
  }
}

function appendingMessagesFeature(text: string, opts: { throwAfterAppend?: boolean; once?: boolean } = {}) {
  let fired = false
  return defineFeature({
    name: `test-append-${text}`,
    apiVersion: 1,
    init() {
      return {
        hooks: [
          {
            slot: "request.context.messages",
            mode: "open" as const,
            handler: async (...args: unknown[]) => {
              if (opts.once && fired) return
              fired = true
              const output = args[1] as { messages: Array<{ parts: Array<Record<string, unknown>> }> }
              output.messages[0]!.parts.push({ type: "text", text })
              if (opts.throwAfterAppend) throw new Error("boom after append")
            },
          },
          {
            slot: "session.compacting",
            mode: "open" as const,
            handler: async () => undefined,
          },
        ],
      }
    },
  })
}

describe("V2 context delivery (typed host contract)", () => {
  let savedEnv: string | undefined
  beforeEach(() => {
    savedEnv = process.env.OMO_PORT_KIBITZER
    delete process.env.OMO_PORT_KIBITZER
  })
  afterEach(() => {
    if (savedEnv === undefined) delete process.env.OMO_PORT_KIBITZER
    else process.env.OMO_PORT_KIBITZER = savedEnv
  })

  test("#given kibitzer+memory under the typed host #when the context hook runs #then nudge and memory pin land in host-consumed system, take-once on the next request", async () => {
    // given
    process.env.OMO_PORT_KIBITZER = "1"
    const queue = new KibitzerQueue()
    const fake = typedFakeCtx()
    const cleanup = await setupTyped(fake, [
      createMemoryFeature(typedMemoryEngine("prefer bun test in this repo")),
      createKibitzerFeature({ queue }),
    ], { options: { kibitzer: true }, durableConfig: { kibitzer: { enabled: true } } })
    try {
      const enqueueTool = fake.tools.find((t) => t.name === "kibitzer_enqueue")!
      await enqueueTool.execute({ sessionID: "child-1", text: "typed-host nudge" }, { sessionID: "parent-1", agent: "sisyphus" } as never)
      expect(queue.count("child-1")).toBe(1)
      // when
      const input = typedContextInput("child-1")
      await fake.hooks.get("context")!(input)
      // then (host reads the mutated input; callback return discarded)
      const texts = hostSystemTexts(input)
      expect(texts).toContain("typed-host nudge")
      expect(texts.join("\n")).toContain("<memory-pin>")
      expect(texts.join("\n")).toContain("prefer bun test in this repo")
      expect(hostMessageTexts(input)).toEqual(["working"])
      expect(queue.count("child-1")).toBe(0)
      // when the next request for the same session runs
      const input2 = typedContextInput("child-1")
      await fake.hooks.get("context")!(input2)
      // then (take-once: no nudge or second pin)
      expect(hostSystemTexts(input2)).toEqual(["BASE SYSTEM"])
    } finally {
      await cleanup()
    }
  })

  test("#given a frozen system array (writable field) #when a messages delta folds #then reassignment delivers it into host-consumed system", async () => {
    // given
    const fake = typedFakeCtx()
    const cleanup = await setupTyped(fake, [appendingMessagesFeature("fallback-system-text")])
    try {
      const input = typedContextInput("ses-frozen-sys")
      input["system"] = Object.freeze([{ type: "text", text: "BASE SYSTEM" }])
      // when
      await fake.hooks.get("context")!(input)
      // then
      expect(hostSystemTexts(input)).toEqual(["BASE SYSTEM", "fallback-system-text"])
    } finally {
      await cleanup()
    }
  })

  test("#given frozen input+system but a writable messages array #when a messages delta folds #then it lands as a system-role message the host consumes", async () => {
    // given
    const fake = typedFakeCtx()
    const cleanup = await setupTyped(fake, [appendingMessagesFeature("fallback-messages-text")])
    try {
      const input = typedContextInput("ses-frozen-input")
      input["system"] = Object.freeze([{ type: "text", text: "BASE SYSTEM" }])
      Object.freeze(input)
      // when
      await fake.hooks.get("context")!(input)
      // then
      expect(hostSystemTexts(input)).toEqual(["BASE SYSTEM"])
      expect(hostMessageTexts(input)).toContain("fallback-messages-text")
    } finally {
      await cleanup()
    }
  })

  test("#given every channel frozen on the first request #when the next writable request runs #then the buffered delta delivers exactly once", async () => {
    // given
    const fake = typedFakeCtx()
    const cleanup = await setupTyped(fake, [appendingMessagesFeature("buffered-retry-text", { once: true })])
    try {
      const frozen = typedContextInput("ses-buffered")
      const msg = (frozen["messages"] as Array<Record<string, unknown>>)[0]!
      Object.freeze((msg["content"] as unknown[]))
      Object.freeze(msg)
      Object.freeze(frozen["messages"] as unknown[])
      frozen["system"] = Object.freeze([{ type: "text", text: "BASE SYSTEM" }])
      Object.freeze(frozen)
      // when
      await fake.hooks.get("context")!(frozen)
      // then (nothing delivered, nothing thrown)
      expect(hostSystemTexts(frozen)).toEqual(["BASE SYSTEM"])
      expect(hostMessageTexts(frozen)).toEqual(["working"])
      // when the next request for the same session is writable
      const writable = typedContextInput("ses-buffered")
      await fake.hooks.get("context")!(writable)
      // then (buffered retry landed once; one-shot handler did not refire)
      expect(hostSystemTexts(writable).filter((t) => t === "buffered-retry-text")).toHaveLength(1)
    } finally {
      await cleanup()
    }
  })

  test("#given a messages handler that throws after appending #when the context hook runs #then its delta and the next handler's delta both reach host-consumed system", async () => {
    // given
    const fake = typedFakeCtx()
    const cleanup = await setupTyped(fake, [
      appendingMessagesFeature("after-throw-text", { throwAfterAppend: true }),
      appendingMessagesFeature("second-handler-text"),
    ])
    try {
      const input = typedContextInput("ses-throw")
      // when
      await fake.hooks.get("context")!(input)
      // then
      expect(hostSystemTexts(input)).toContain("after-throw-text")
      expect(hostSystemTexts(input)).toContain("second-handler-text")
    } finally {
      await cleanup()
    }
  })

  test("#given the real rules-injector #when the context hook runs under the typed host #then rule file contents land in host-consumed system, including with a frozen system array", async () => {
    // given
    const projectDir = mkdtempSync(join(tmpdir(), "omo-port-rules-"))
    try {
      mkdirSync(join(projectDir, ".omo", "rules"), { recursive: true })
      writeFileSync(join(projectDir, ".omo", "rules", "probe.md"), "RULEPROBE_CONTENT_LINE\n", "utf8")
      const fake = typedFakeCtx()
      const cleanup = await setupTyped(fake, [createRulesInjectorFeature({ projectDir })])
      try {
        // when (writable typed input)
        const input = typedContextInput("ses-rules")
        await fake.hooks.get("context")!(input)
        // then
        expect(hostSystemTexts(input).join("\n")).toContain("RULEPROBE_CONTENT_LINE")
        // when (frozen system array, writable field)
        const frozenSys = typedContextInput("ses-rules")
        frozenSys["system"] = Object.freeze([{ type: "text", text: "BASE SYSTEM" }])
        await fake.hooks.get("context")!(frozenSys)
        // then
        expect(hostSystemTexts(frozenSys).join("\n")).toContain("RULEPROBE_CONTENT_LINE")
      } finally {
        await cleanup()
      }
    } finally {
      rmSync(projectDir, { recursive: true, force: true })
    }
  })
})

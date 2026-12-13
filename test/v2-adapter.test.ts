// given / when / then
import { describe, expect, test } from "bun:test"
import { clientFromV2, createV2PluginDef, type V2Context } from "../src/kernel/v2-adapter.ts"
import { MicroFeatureRegistry } from "../src/kernel/composer.ts"
import { defineFeature } from "../src/kernel/micro-feature.ts"
import { createRegistry } from "../src/index.ts"
import pluginDefault from "../src/index.ts"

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

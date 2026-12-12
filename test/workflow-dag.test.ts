import { describe, expect, test } from "bun:test"
import { DagEngine, createWorkflowDagFeature, fingerprint } from "../src/features/workflow-dag.ts"
import type { HostClient } from "../src/kernel/host-types.ts"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"

type Tool = { description: string; execute(args: Record<string, unknown>, ctx?: { sessionID: string }): Promise<unknown> }
function makeCtx(sharedData?: Map<string, unknown>): { ctx: FeatureContext; data: Map<string, unknown>; services: Map<string, unknown> } {
  const data = sharedData ?? new Map<string, unknown>()
  const services = new Map<string, unknown>()
  const client: HostClient = { session: { prompt: async () => null, promptAsync: async () => null, messages: async () => null, abort: async () => null } }
  const ctx: FeatureContext = {
    log: () => undefined,
    location: { directory: "/tmp/proj", worktree: "/tmp/proj" },
    options: {},
    config: {},
    client,
    storage: {
      get: async (key: string) => data.get(key),
      set: async (key: string, value: unknown) => { data.set(key, value) },
      delete: async (key: string) => { data.delete(key) },
    },
    paths: { agentDir: "/tmp/agent", dataDir: "/tmp/data", projectDir: "/tmp/proj" },
    injector: { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false },
    services,
    deferStartupWork: () => undefined,
  }
  return { ctx, data, services }
}
async function toolOf(ctx: FeatureContext): Promise<Tool> {
  const reg = await createWorkflowDagFeature().init(ctx); return reg.tools?.["workflow"] as Tool }
function asRec(v: unknown): Record<string, unknown> { return v as Record<string, unknown> }
function nodesOf(out: Record<string, unknown>): Array<Record<string, unknown>> {
  return asRec(out["snapshot"])["nodes"] as Array<Record<string, unknown>> }
function countsOf(out: Record<string, unknown>): Record<string, unknown> { return asRec(asRec(out["snapshot"])["counts"]) }
function ids(nodes: Array<Record<string, unknown>>): string[] { return nodes.map((n) => String(n["id"])) }

describe("DagEngine", () => {
  describe("#given a chain a->b->c plus independent d", () => {
    const chain = (): DagEngine =>
      new DagEngine([{ id: "a" }, { id: "b", dependsOn: ["a"] }, { id: "c", dependsOn: ["b"] }, { id: "d" }])
    describe("#when readyNodes is read before and after completions", () => {
      test("#then only pending nodes whose deps completed are ready, in dep order", () => {
        const engine = chain()
        expect(engine.readyNodes().map((n) => n.id)).toEqual(["a", "d"])
        engine.complete("a")
        expect(engine.readyNodes().map((n) => n.id)).toEqual(["b", "d"])
        engine.complete("b")
        expect(engine.readyNodes().map((n) => n.id)).toEqual(["c", "d"])
        expect(engine.snapshot().counts).toEqual({ pending: 2, running: 0, completed: 2, failed: 0, cancelled: 0 })
      })
    })
  })

  describe("#given a chain a->b->c and a completed outsider x", () => {
    describe("#when cancel(a) runs", () => {
      test("#then the cascade cancels every dependent but preserves completed nodes", () => {
        const engine = new DagEngine([{ id: "a" }, { id: "b", dependsOn: ["a"] }, { id: "c", dependsOn: ["b"] }, { id: "x" }])
        engine.complete("x")
        engine.cancel("a")
        const byId = new Map(engine.snapshot().nodes.map((n) => [n.id, n.status]))
        expect(byId.get("a")).toBe("cancelled")
        expect(byId.get("b")).toBe("cancelled")
        expect(byId.get("c")).toBe("cancelled")
        expect(byId.get("x")).toBe("completed")
        expect(engine.snapshot().counts.cancelled).toBe(3)
        expect(engine.readyNodes()).toEqual([])
      })
    })
  })

  describe("#given failed and blocked nodes", () => {
    describe("#when retry is called", () => {
      test("#then attempts increment and a node returns to pending only once its deps completed", () => {
        const engine = new DagEngine([{ id: "a" }, { id: "b", dependsOn: ["a"] }])
        engine.fail("a")
        expect(engine.retry("a")?.attempts).toBe(1)
        expect(engine.getNode("a")?.status).toBe("pending")
        engine.fail("a")
        expect(engine.retry("a")?.attempts).toBe(2)
        engine.cancel("b")
        expect(engine.retry("b")?.attempts).toBe(1)
        expect(engine.getNode("b")?.status).toBe("cancelled")
        engine.complete("a")
        expect(engine.retry("b")?.status).toBe("pending")
        expect(engine.retry("b")?.attempts).toBe(2)
        engine.complete("b")
        expect(engine.retry("b")?.attempts).toBe(2)
        expect(engine.getNode("b")?.status).toBe("completed")
      })
    })
  })

  describe("#given the same definition written with different key order", () => {
    describe("#when fingerprint hashes it", () => {
      test("#then the sha256 is identical; a changed value differs", () => {
        const left: unknown = { nodes: [{ id: "b", dependsOn: ["a"], label: "B" }], policy: { wave: 1, cap: 2 } }
        const right: unknown = { policy: { cap: 2, wave: 1 }, nodes: [{ label: "B", dependsOn: ["a"], id: "b" }] }
        expect(fingerprint(left)).toBe(fingerprint(right))
        expect(fingerprint(left)).toMatch(/^[0-9a-f]{64}$/)
        expect(DagEngine.fingerprint(left)).toBe(fingerprint(left))
        expect(fingerprint({ a: 1 })).not.toBe(fingerprint({ a: 2 }))
      })
    })
  })

  describe("#given three independent nodes and a chain", () => {
    describe("#when runNext(maxConcurrent) admits work", () => {
      test("#then the single-admission cap promotes at most the free slots and never a blocked node", () => {
        const engine = new DagEngine([{ id: "a" }, { id: "b" }, { id: "c" }])
        expect(engine.runNext(1).map((n) => n.id)).toEqual(["a"])
        expect(engine.runNext(1)).toEqual([])
        expect(engine.snapshot().counts.running).toBe(1)
        engine.complete("a")
        expect(engine.runNext(1).map((n) => n.id)).toEqual(["b"])
        const wide = new DagEngine([{ id: "a" }, { id: "b" }, { id: "c" }])
        expect(wide.runNext(2).map((n) => n.id)).toEqual(["a", "b"])
        const blocked = new DagEngine([{ id: "a" }, { id: "b", dependsOn: ["a"] }])
        expect(blocked.runNext(2).map((n) => n.id)).toEqual(["a"])
        expect(blocked.getNode("b")?.status).toBe("pending")
      })
    })
  })

  describe("#given cyclic, self-dependent and missing-dependency graphs", () => {
    describe("#when validate runs", () => {
      test("#then each defect is reported and a sound graph reports nothing", () => {
        expect(new DagEngine([{ id: "a" }, { id: "b", dependsOn: ["a"] }]).validate()).toEqual([])
        expect(new DagEngine([{ id: "a", dependsOn: ["b"] }, { id: "b", dependsOn: ["a"] }]).validate()).toContain("dependency cycle: a -> b -> a")
        expect(new DagEngine([{ id: "a", dependsOn: ["a"] }]).validate()).toContain("node a depends on itself")
        expect(new DagEngine([{ id: "a", dependsOn: ["ghost"] }]).validate()).toContain("node a depends on missing node ghost")
      })
    })
  })

  describe("#given a snapshot with attempts and a prompt", () => {
    describe("#when fromSnapshot restores it", () => {
      test("#then status, attempts and prompt survive; malformed input yields undefined", () => {
        const engine = new DagEngine([{ id: "a", prompt: "do a", dependsOn: [] }, { id: "b", dependsOn: ["a"] }])
        engine.fail("a"); engine.retry("a")
        const restored = DagEngine.fromSnapshot(JSON.parse(JSON.stringify(engine.snapshot())) as unknown)
        expect(restored?.getNode("a")).toMatchObject({ status: "pending", attempts: 1, prompt: "do a" })
        expect(restored?.getNode("b")?.status).toBe("pending")
        expect(DagEngine.fromSnapshot("nope")).toBeUndefined()
        expect(DagEngine.fromSnapshot({ nodes: "nope" })).toBeUndefined()
      })
    })
  })
})

describe("createWorkflowDagFeature", () => {
  test("#then it claims the workflow tool, /dag command and dag-engine service", () => {
    const feature = createWorkflowDagFeature()
    expect(feature.name).toBe("workflow-dag")
    expect(feature.provides).toEqual(["dag-engine"])
    expect(feature.claims).toEqual({ tools: ["workflow"], commands: ["/dag"] })
  })

  describe("#given a started workflow w1 (a running, b pending on a)", () => {
    describe("#when user-only ops run without __userConfirmed", () => {
      test("#then each returns the refusal error and mutates nothing; confirmed ops then apply", async () => {
        const { ctx, data, services } = makeCtx()
        const tool = await toolOf(ctx)
        const call = async (args: Record<string, unknown>): Promise<Record<string, unknown>> =>
          asRec(await tool.execute(args, { sessionID: "s1" }))
        const started = await call({
          action: "start", workflowId: "w1",
          nodes: [{ id: "a" }, { id: "b", dependsOn: ["a"] }],
        })
        expect(started["promoted"]).toEqual([])
        expect(started["execution"]).toBe("pending")
        expect(countsOf(started)).toMatchObject({ running: 0, pending: 2 })
        const refused = { error: "user-only operation refused" }
        expect(await call({ action: "send", workflowId: "w1", nodeId: "b", message: "hi" })).toEqual(refused)
        expect(await call({ action: "guide", workflowId: "w1", nodeId: "b", message: "hi" })).toEqual(refused)
        expect(await call({ action: "amend", workflowId: "w1", addNodes: [{ id: "c" }] })).toEqual(refused)
        expect(await call({ action: "cancel_node", workflowId: "w1", nodeId: "b" })).toEqual(refused)
        expect(await call({ action: "cancel", workflowId: "w1", nodeId: "b" })).toEqual(refused)
        const after = await call({ action: "snapshot", workflowId: "w1" })
        expect(ids(nodesOf(after))).toEqual(["a", "b"])
        expect(countsOf(after)).toMatchObject({ running: 0, pending: 2, cancelled: 0 })
        const sent = await call({ action: "send", workflowId: "w1", nodeId: "b", message: "hi", __userConfirmed: true })
        expect(sent["mode"]).toBe("guidance")
        const amended = await call({ action: "amend", workflowId: "w1", __userConfirmed: true, addNodes: [{ id: "c", dependsOn: ["b"] }] })
        expect(ids(nodesOf(amended))).toEqual(["a", "b", "c"])
        const cancelled = await call({ action: "cancel_node", workflowId: "w1", nodeId: "b", __userConfirmed: true })
        expect(countsOf(cancelled)).toMatchObject({ running: 0, pending: 1, cancelled: 2 })
        const persisted = data.get("workflow-dag/w1")
        expect(typeof persisted).toBe("string")
        const snap = asRec(JSON.parse(String(persisted)) as unknown)
        expect((snap["nodes"] as unknown[]).length).toBe(3)
        expect(services.get("workflow-dag:w1")).toBeInstanceOf(DagEngine)
        expect(services.get("dag-engine")).toBeInstanceOf(Map)
      })
    })
  })

  describe("#given a workflow driven through services and attach", () => {
    describe("#when nodes complete outside the tool and wait/attach/list run", () => {
      test("#then retry, admission, settled wait and list reflect the shared engine", async () => {
        const { ctx, services } = makeCtx()
        const tool = await toolOf(ctx)
        const call = async (args: Record<string, unknown>): Promise<Record<string, unknown>> =>
          asRec(await tool.execute(args, { sessionID: "s1" }))
        await call({ action: "start", workflowId: "w2", nodes: [{ id: "x" }, { id: "y", dependsOn: ["x"] }] })
        const engine = services.get("workflow-dag:w2") as DagEngine
        engine.fail("x")
        const retried = await call({ action: "retry", workflowId: "w2", nodeId: "x" })
        expect(asRec(retried["node"])["attempts"]).toBe(1)
        expect(asRec(retried["node"])["status"]).toBe("pending")
        engine.complete("x")
        const attached = await call({ action: "attach", workflowId: "w2" })
        expect(attached["promoted"]).toEqual([])
        expect(attached["execution"]).toBe("pending")
        expect(countsOf(attached)).toMatchObject({ pending: 1, running: 0 })
        const waiting = await call({ action: "wait", workflowId: "w2" })
        expect(waiting["settled"]).toBe(false)
        engine.complete("y")
        const settled = await call({ action: "wait", workflowId: "w2" })
        expect(settled["settled"]).toBe(true)
        const listed = await call({ action: "list" })
        const workflows = listed["workflows"] as Array<Record<string, unknown>>
        expect(workflows.map((w) => w["workflowId"])).toEqual(["w2"])
        expect(await call({ action: "snapshot", workflowId: "nope" })).toMatchObject({ error: "workflow not found" })
      })
    })
  })

  describe("#given no session-runner service registered", () => {
    describe("#when a workflow starts", () => {
      test("#then nodes honestly stay pending instead of being marked running", async () => {
        const { ctx } = makeCtx()
        const tool = await toolOf(ctx)
        const started = asRec(await tool.execute({ action: "start", workflowId: "wp", nodes: [{ id: "a" }, { id: "b", dependsOn: ["a"] }] }, { sessionID: "s1" }))
        expect(started["promoted"]).toEqual([])
        expect(started["executed"]).toEqual([])
        expect(started["execution"]).toBe("pending")
        expect(countsOf(started)).toMatchObject({ pending: 2, running: 0 })
      })
    })
  })

  describe("#given a session-runner function service", () => {
    describe("#when a chain starts", () => {
      test("#then each admitted node executes in dependency order and completes", async () => {
        const { ctx, services } = makeCtx()
        const seen: Array<Record<string, unknown>> = []
        services.set("session-runner", async (req: Record<string, unknown>) => { seen.push(req); return { status: "completed", output: `ok-${String(req["nodeId"])}` } })
        const tool = await toolOf(ctx)
        const started = asRec(await tool.execute({
          action: "start", workflowId: "wr",
          nodes: [{ id: "a", label: "Alpha", prompt: "do alpha" }, { id: "b", label: "Beta", prompt: "do beta", dependsOn: ["a"] }],
        }, { sessionID: "s1" }))
        expect(started["execution"]).toBe("session-runner")
        expect(started["promoted"]).toEqual(["a", "b"])
        expect(seen.map((r) => r["prompt"])).toEqual(["do alpha", "do beta"])
        expect(seen.map((r) => r["nodeId"])).toEqual(["a", "b"])
        const executed = started["executed"] as Array<Record<string, unknown>>
        expect(executed.map((e) => [e["nodeId"], e["status"], e["output"]])).toEqual([["a", "completed", "ok-a"], ["b", "completed", "ok-b"]])
        expect(countsOf(started)).toMatchObject({ completed: 2, pending: 0, running: 0 })
      })
    })
  })

  describe("#given a session-runner object whose run fails one node", () => {
    describe("#when an independent node and a dependent are started", () => {
      test("#then the failed node fails, its dependent stays pending, the independent node completes", async () => {
        const { ctx, services } = makeCtx()
        services.set("session-runner", { run: async (req: { nodeId: string }) => req.nodeId === "a" ? { status: "failed", error: "boom" } : { status: "completed" } })
        const tool = await toolOf(ctx)
        const started = asRec(await tool.execute({
          action: "start", workflowId: "wf", maxConcurrent: 1,
          nodes: [{ id: "a" }, { id: "b", dependsOn: ["a"] }, { id: "c" }],
        }, { sessionID: "s1" }))
        const executed = started["executed"] as Array<Record<string, unknown>>
        expect(executed.map((e) => [e["nodeId"], e["status"]])).toEqual([["a", "failed"], ["c", "completed"]])
        expect(executed[0]?.["error"]).toBe("boom")
        expect(countsOf(started)).toMatchObject({ failed: 1, completed: 1, pending: 1 })
        expect(ids(nodesOf(started))).toEqual(["a", "b", "c"])
      })
    })
  })

  describe("#given a session-runner that throws and one that reports running", () => {
    describe("#when nodes execute", () => {
      test("#then a throw fails only that node and a running report leaves the node running", async () => {
        const first = makeCtx()
        first.services.set("session-runner", { executeNode: async () => { throw new Error("runner down") } })
        const toolA = await toolOf(first.ctx)
        const failedRun = asRec(await toolA.execute({ action: "start", workflowId: "wt", nodes: [{ id: "a" }] }, { sessionID: "s1" }))
        expect(countsOf(failedRun)).toMatchObject({ failed: 1 })
        expect((failedRun["executed"] as Array<Record<string, unknown>>)[0]).toMatchObject({ nodeId: "a", status: "failed", error: "runner down" })
        const second = makeCtx()
        let calls = 0
        second.services.set("session-runner", async () => { calls += 1; return { status: "running", sessionID: "sess-1" } })
        const toolB = await toolOf(second.ctx)
        const runningRun = asRec(await toolB.execute({ action: "start", workflowId: "wrun", nodes: [{ id: "a" }] }, { sessionID: "s1" }))
        expect(countsOf(runningRun)).toMatchObject({ running: 1 })
        const waited = asRec(await toolB.execute({ action: "wait", workflowId: "wrun" }, { sessionID: "s1" }))
        expect(waited["settled"]).toBe(false)
        expect(calls).toBe(1)
      })
    })
  })

  describe("#given a runner that fails first and succeeds on retry", () => {
    describe("#when retry runs after the flip", () => {
      test("#then the retried node executes through the runner and completes", async () => {
        const { ctx, services } = makeCtx()
        let failing = true
        services.set("session-runner", async () => failing ? { status: "failed", error: "no" } : { status: "completed" })
        const tool = await toolOf(ctx)
        const call = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => asRec(await tool.execute(args, { sessionID: "s1" }))
        const started = await call({ action: "start", workflowId: "wretry", nodes: [{ id: "a" }] })
        expect(countsOf(started)).toMatchObject({ failed: 1 })
        failing = false
        const retried = await call({ action: "retry", workflowId: "wretry", nodeId: "a" })
        expect(retried["execution"]).toBe("session-runner")
        expect(asRec(retried["node"])).toMatchObject({ attempts: 1, status: "completed" })
        expect(countsOf(retried)).toMatchObject({ completed: 1, failed: 0 })
      })
    })
  })

  describe("#given a cyclic definition and a persisted workflow", () => {
    describe("#when start refuses the cycle and a fresh feature instance loads storage", () => {
      test("#then the cycle is invalid_definition without persisting, and the persisted workflow rehydrates", async () => {
        const { ctx, data } = makeCtx()
        const tool = await toolOf(ctx)
        const call = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => asRec(await tool.execute(args, { sessionID: "s1" }))
        const cyclic = await call({ action: "start", workflowId: "wcyc", nodes: [{ id: "a", dependsOn: ["b"] }, { id: "b", dependsOn: ["a"] }] })
        expect(cyclic["error"]).toBe("invalid_definition")
        expect(cyclic["validation"]).toEqual(["dependency cycle: a -> b -> a"])
        expect(await call({ action: "snapshot", workflowId: "wcyc" })).toMatchObject({ error: "workflow not found" })
        await call({ action: "start", workflowId: "wkeep", nodes: [{ id: "a" }, { id: "b", dependsOn: ["a"] }] })
        await call({ action: "cancel_node", workflowId: "wkeep", nodeId: "b", __userConfirmed: true })
        const amendCycle = await call({ action: "amend", workflowId: "wkeep", __userConfirmed: true, addNodes: [{ id: "z", dependsOn: ["z"] }] })
        expect(amendCycle["error"]).toBe("invalid_definition")
        const fresh = makeCtx(data)
        const freshTool = await toolOf(fresh.ctx)
        const restored = asRec(await freshTool.execute({ action: "snapshot", workflowId: "wkeep" }, { sessionID: "s2" }))
        expect(ids(nodesOf(restored))).toEqual(["a", "b"])
        expect(countsOf(restored)).toMatchObject({ pending: 1, cancelled: 1 })
      })
    })
  })
})

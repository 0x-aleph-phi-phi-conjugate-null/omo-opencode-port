import { createHash } from "node:crypto"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
export type DagNodeStatus = "pending" | "running" | "completed" | "failed" | "cancelled"
export interface DagNode { id: string; label: string; dependsOn: string[]; status: DagNodeStatus; attempts: number; prompt?: string }
export interface DagNodeInput { id: string; label?: string; dependsOn?: readonly string[]; prompt?: string }
export interface DagSnapshot { nodes: DagNode[]; counts: Record<DagNodeStatus, number> }
export interface SessionRunRequest { workflowId: string; nodeId: string; label: string; prompt: string; dependsOn: string[]; attempt: number; sessionID?: string; context?: string }
export interface SessionRunOutcome { nodeId: string; status: DagNodeStatus; sessionID?: string; output?: string; error?: string }
export interface SessionRunnerPortObject {
  run?: (request: SessionRunRequest) => Promise<unknown>
  execute?: (request: SessionRunRequest) => Promise<unknown>
  runNode?: (request: SessionRunRequest) => Promise<unknown>
  executeNode?: (request: SessionRunRequest) => Promise<unknown>
  start?: (request: SessionRunRequest) => Promise<unknown>
  promptAsync?: (request: SessionRunRequest) => Promise<unknown>
  prompt?: (request: SessionRunRequest) => Promise<unknown>
  session?: { promptAsync?: (request: SessionRunRequest) => Promise<unknown>; prompt?: (request: SessionRunRequest) => Promise<unknown> }
  client?: { session?: { promptAsync?: (request: SessionRunRequest) => Promise<unknown>; prompt?: (request: SessionRunRequest) => Promise<unknown> } }
}
export type SessionRunnerPort = ((request: SessionRunRequest) => Promise<unknown>) | SessionRunnerPortObject
function isRecord(v: unknown): v is Record<string, unknown> { return typeof v === "object" && v !== null && !Array.isArray(v) }
function str(v: unknown): string | undefined { return typeof v === "string" && v.length > 0 ? v : undefined }
function strList(v: unknown): string[] { return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [] }
function num(v: unknown, fallback: number): number { const p = typeof v === "number" ? v : Number(v); return Number.isFinite(p) ? Math.trunc(p) : fallback }
function cloneNode(n: DagNode): DagNode { return { ...n, dependsOn: [...n.dependsOn] } }
function sameSet(a: readonly string[], b: readonly string[]): boolean { const l = [...a].sort(), r = [...b].sort(); return l.length === r.length && l.every((v, i) => v === r[i]) }
function canonical(v: unknown, key?: string): string {
  if (Array.isArray(v)) {
    const items = key === "dependsOn" && v.every((x) => typeof x === "string") ? [...v].sort() : v
    return `[${items.map((x) => canonical(x)).join(",")}]`
  }
  if (isRecord(v)) return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(v[k], k)}`).join(",")}}`
  return JSON.stringify(v) ?? "null"
}
export function fingerprint(definition: unknown): string { return createHash("sha256").update(canonical(definition)).digest("hex") }
function graphErrors(graph: ReadonlyMap<string, readonly string[]>): string[] {
  const errors: string[] = []
  for (const [id, deps] of graph) for (const d of deps) {
    if (d === id) errors.push(`node ${id} depends on itself`)
    else if (!graph.has(d)) errors.push(`node ${id} depends on missing node ${d}`)
  }
  const state = new Map<string, "visiting" | "done">()
  const stack: string[] = []
  const visit = (id: string): void => {
    state.set(id, "visiting"); stack.push(id)
    for (const d of graph.get(id) ?? []) {
      if (!graph.has(d) || d === id) continue
      const s = state.get(d)
      if (s === "visiting") { const i = stack.indexOf(d); errors.push(`dependency cycle: ${[...stack.slice(i), d].join(" -> ")}`) }
      else if (!s) visit(d)
    }
    stack.pop(); state.set(id, "done")
  }
  for (const id of graph.keys()) if (!state.has(id)) visit(id)
  return [...new Set(errors)]
}
type RunnerFn = (request: SessionRunRequest) => Promise<unknown>
function resolveSessionRunner(candidate: unknown): RunnerFn | undefined {
  if (typeof candidate === "function") return candidate as RunnerFn
  if (!isRecord(candidate)) return undefined
  for (const name of ["run", "execute", "runNode", "executeNode", "start", "promptAsync", "prompt"]) {
    const fn = candidate[name]
    if (typeof fn === "function") return (request) => (fn as (this: unknown, r: SessionRunRequest) => Promise<unknown>).call(candidate, request)
  }
  const client = candidate["client"]
  const nested = [candidate["session"], isRecord(client) ? client["session"] : undefined]
  for (const session of nested) {
    if (!isRecord(session)) continue
    for (const name of ["promptAsync", "prompt"]) {
      const fn = session[name]
      if (typeof fn === "function") return (request) => (fn as (this: unknown, r: SessionRunRequest) => Promise<unknown>).call(session, request)
    }
  }
  return undefined
}
interface SteerRequest { workflowId: string; nodeId: string; message: string; sessionID?: string }
function resolveSteer(candidate: unknown): ((request: SteerRequest) => Promise<unknown>) | undefined {
  if (!isRecord(candidate)) return undefined
  for (const name of ["steer", "send", "guide", "sendMessage"]) {
    const fn = candidate[name]
    if (typeof fn === "function") return (request) => (fn as (this: unknown, r: SteerRequest) => Promise<unknown>).call(candidate, request)
  }
  return undefined
}
function interpretRunResult(nodeId: string, value: unknown): SessionRunOutcome {
  if (typeof value === "string" && value.length > 0) return { nodeId, status: "completed", output: value.slice(0, 2000) }
  if (!isRecord(value)) return { nodeId, status: "completed" }
  const statusRaw = str(value["status"]) ?? str(value["state"])
  const sessionID = str(value["sessionID"]) ?? str(value["sessionId"])
  const outputRaw = value["output"] ?? value["result"] ?? value["text"]
  const output = typeof outputRaw === "string" && outputRaw.length > 0 ? outputRaw.slice(0, 2000) : undefined
  const errRaw = value["error"]
  let errStr: string | undefined
  if (typeof errRaw === "string" && errRaw.length > 0) errStr = errRaw
  else if (errRaw !== undefined && errRaw !== null && errRaw !== false) { try { errStr = JSON.stringify(errRaw) } catch { errStr = String(errRaw) } }
  const st = statusRaw?.toLowerCase()
  let status: DagNodeStatus = "completed"
  if (st && ["failed", "error", "errored", "failure"].includes(st)) status = "failed"
  else if (st && ["cancelled", "canceled", "aborted"].includes(st)) status = "cancelled"
  else if (st && ["running", "pending", "queued", "active", "in_progress", "in-progress"].includes(st)) status = "running"
  else if (errStr) status = "failed"
  else if (value["ok"] === false) status = "failed"
  return { nodeId, status, ...(sessionID ? { sessionID } : {}), ...(output ? { output } : {}), ...(status === "failed" && errStr ? { error: errStr } : {}) }
}
function nodeInputs(v: unknown): DagNodeInput[] {
  if (!Array.isArray(v)) return []
  const out: DagNodeInput[] = []
  for (const item of v) {
    if (!isRecord(item)) continue
    const id = str(item["id"])
    if (!id) continue
    const prompt = str(item["prompt"]) ?? str(item["task"])
    out.push({ id, ...(str(item["label"]) ? { label: str(item["label"]) } : {}), ...(Array.isArray(item["dependsOn"]) ? { dependsOn: strList(item["dependsOn"]) } : {}), ...(prompt ? { prompt } : {}) })
  }
  return out
}
const DAG_STATUSES: readonly DagNodeStatus[] = ["pending", "running", "completed", "failed", "cancelled"]
export class DagEngine {
  static fingerprint(definition: unknown): string { return fingerprint(definition) }
  static fromSnapshot(snapshot: unknown): DagEngine | undefined {
    if (!isRecord(snapshot) || !Array.isArray(snapshot["nodes"])) return undefined
    const engine = new DagEngine()
    for (const item of snapshot["nodes"]) {
      if (!isRecord(item)) continue
      const id = str(item["id"])
      if (!id || engine.nodesById.has(id)) continue
      const rawStatus = item["status"]
      const status: DagNodeStatus = typeof rawStatus === "string" && (DAG_STATUSES as readonly string[]).includes(rawStatus) ? rawStatus as DagNodeStatus : "pending"
      const prompt = str(item["prompt"])
      engine.nodesById.set(id, { id, label: str(item["label"]) ?? id, dependsOn: [...new Set(strList(item["dependsOn"]))], status, attempts: Math.max(0, num(item["attempts"], 0)), ...(prompt ? { prompt } : {}) })
    }
    return engine
  }
  private readonly nodesById = new Map<string, DagNode>()
  constructor(nodes: readonly DagNodeInput[] = []) { for (const n of nodes) this.addNode(n) }
  validate(): string[] { return graphErrors(new Map([...this.nodesById.values()].map((n) => [n.id, n.dependsOn] as const))) }
  addNode(input: DagNodeInput): DagNode {
    const existing = this.nodesById.get(input.id)
    if (existing) return cloneNode(existing)
    const node: DagNode = { id: input.id, label: input.label ?? input.id, dependsOn: [...new Set(input.dependsOn ?? [])], status: "pending", attempts: 0, ...(input.prompt ? { prompt: input.prompt } : {}) }
    this.nodesById.set(node.id, node)
    return cloneNode(node)
  }
  getNode(id: string): DagNode | undefined { const n = this.nodesById.get(id); return n ? cloneNode(n) : undefined }
  setEdge(id: string, dependsOn: readonly string[]): DagNode | undefined {
    const node = this.nodesById.get(id); if (!node) return undefined
    node.dependsOn = [...new Set(dependsOn)]; return cloneNode(node)
  }
  private depsCompleted(node: DagNode): boolean { return node.dependsOn.every((d) => this.nodesById.get(d)?.status === "completed") }
  readyNodes(): DagNode[] { return [...this.nodesById.values()].filter((n) => n.status === "pending" && this.depsCompleted(n)).map(cloneNode) }
  complete(id: string): DagNode | undefined {
    const node = this.nodesById.get(id); if (!node) return undefined
    if (node.status !== "cancelled") node.status = "completed"
    return cloneNode(node) }
  fail(id: string): DagNode | undefined {
    const node = this.nodesById.get(id); if (!node) return undefined
    if (node.status !== "completed" && node.status !== "cancelled") node.status = "failed"
    return cloneNode(node) }
  retry(id: string): DagNode | undefined {
    const node = this.nodesById.get(id); if (!node) return undefined
    if (node.status === "failed" || node.status === "cancelled") { node.attempts += 1; if (this.depsCompleted(node)) node.status = "pending" }
    return cloneNode(node) }
  cancel(id: string): DagNode | undefined {
    const target = this.nodesById.get(id); if (!target) return undefined
    const dependents = new Map<string, string[]>()
    for (const n of this.nodesById.values()) for (const d of n.dependsOn) {
      const list = dependents.get(d) ?? []; list.push(n.id); dependents.set(d, list)
    }
    const queue = [id], seen = new Set<string>()
    for (let i = 0; i < queue.length; i++) {
      const current = queue[i]; if (current === undefined || seen.has(current)) continue
      seen.add(current)
      const node = this.nodesById.get(current)
      if (node && node.status !== "completed") node.status = "cancelled"
      for (const dep of dependents.get(current) ?? []) queue.push(dep)
    }
    return cloneNode(target)
  }
  runNext(maxConcurrent = 1): DagNode[] {
    const running = [...this.nodesById.values()].filter((n) => n.status === "running").length
    const slots = Math.trunc(maxConcurrent) - running
    if (slots <= 0) return []
    const promoted = this.readyNodes().slice(0, slots)
    for (const n of promoted) { const internal = this.nodesById.get(n.id); if (internal) internal.status = "running" }
    return promoted.map((n) => ({ ...cloneNode(n), status: "running" as DagNodeStatus }))
  }
  snapshot(): DagSnapshot {
    const nodes = [...this.nodesById.values()].map(cloneNode)
    const counts: Record<DagNodeStatus, number> = { pending: 0, running: 0, completed: 0, failed: 0, cancelled: 0 }
    for (const n of nodes) counts[n.status] += 1
    return { nodes, counts }
  }
}

function definitionNodes(args: Record<string, unknown>): DagNodeInput[] {
  if (Array.isArray(args["definition"])) return nodeInputs(args["definition"])
  if (isRecord(args["definition"])) return nodeInputs(args["definition"]["nodes"])
  return nodeInputs(args["nodes"])
}
interface DriveResult { promoted: string[]; executed: SessionRunOutcome[]; execution: "session-runner" | "pending" }
export function createWorkflowDagFeature(): MicroFeature {
  return defineFeature({
    name: "workflow-dag", apiVersion: 1, provides: ["dag-engine"], claims: { tools: ["workflow"], commands: ["/dag"] },
    init(ctx: FeatureContext) {
      const existing = ctx.services?.get("workflow-dag:workflows")
      const workflows: Map<string, DagEngine> = existing instanceof Map ? existing : new Map<string, DagEngine>()
      ctx.services?.set("workflow-dag:workflows", workflows); ctx.services?.set("dag-engine", workflows)
      let seq = 0
      const definitionOf = (e: DagEngine) => ({ nodes: e.snapshot().nodes.map((n) => ({ id: n.id, label: n.label, dependsOn: [...n.dependsOn], ...(n.prompt ? { prompt: n.prompt } : {}) })) })
      const result = (workflowId: string, e: DagEngine, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ workflowId, fingerprint: fingerprint(definitionOf(e)), ...extra, snapshot: e.snapshot() })
      const persist = async (workflowId: string, e: DagEngine): Promise<void> => {
        workflows.set(workflowId, e); ctx.services?.set(`workflow-dag:${workflowId}`, e)
        await ctx.storage?.set(`workflow-dag/${workflowId}`, JSON.stringify(e.snapshot()))
      }
      const load = async (workflowId: string): Promise<DagEngine | undefined> => {
        const cached = ctx.services?.get(`workflow-dag:${workflowId}`)
        if (cached instanceof DagEngine) { workflows.set(workflowId, cached); return cached }
        const inMemory = workflows.get(workflowId)
        if (inMemory) return inMemory
        const raw = await ctx.storage?.get(`workflow-dag/${workflowId}`)
        if (raw === undefined || raw === null) return undefined
        let parsed: unknown = raw
        if (typeof raw === "string") { try { parsed = JSON.parse(raw) as unknown } catch { return undefined } }
        const restored = DagEngine.fromSnapshot(parsed)
        if (restored) { workflows.set(workflowId, restored); ctx.services?.set(`workflow-dag:${workflowId}`, restored) }
        return restored
      }
      const runnerOf = (): RunnerFn | undefined => resolveSessionRunner(ctx.services?.get("session-runner"))
      const drive = async (workflowId: string, engine: DagEngine, args: Record<string, unknown>, toolCtx?: { sessionID?: string }): Promise<DriveResult> => {
        const runner = runnerOf()
        if (!runner) return { promoted: [], executed: [], execution: "pending" }
        const promotedAll: string[] = []
        const executed: SessionRunOutcome[] = []
        const cap = num(args["maxConcurrent"], 1)
        const context = str(args["prompt"])
        for (let guard = 0; guard <= engine.snapshot().nodes.length; guard++) {
          const promoted = engine.runNext(cap)
          if (promoted.length === 0) break
          for (const n of promoted) promotedAll.push(n.id)
          await persist(workflowId, engine)
          const outcomes = await Promise.all(promoted.map(async (n): Promise<SessionRunOutcome> => {
            const node = engine.getNode(n.id) ?? n
            const request: SessionRunRequest = { workflowId, nodeId: n.id, label: node.label, prompt: node.prompt ?? node.label, dependsOn: [...node.dependsOn], attempt: node.attempts, ...(toolCtx?.sessionID ? { sessionID: toolCtx.sessionID } : {}), ...(context ? { context } : {}) }
            try { return interpretRunResult(n.id, await runner(request)) }
            catch (err) { return { nodeId: n.id, status: "failed", error: err instanceof Error ? err.message : String(err) } }
          }))
          for (const outcome of outcomes) {
            if (outcome.status === "completed") engine.complete(outcome.nodeId)
            else if (outcome.status === "failed") engine.fail(outcome.nodeId)
            else if (outcome.status === "cancelled") engine.cancel(outcome.nodeId)
            executed.push(outcome)
          }
          await persist(workflowId, engine)
        }
        return { promoted: promotedAll, executed, execution: "session-runner" }
      }
      const nodeIdOf = (args: Record<string, unknown>): string | undefined => str(args["nodeId"]) ?? str(args["node_id"])
      const execute = async (args: Record<string, unknown>, toolCtx?: { sessionID?: string }): Promise<unknown> => {
        const action = str(args["action"]) ?? ""
        const userOnly = action === "send" || action === "amend" || action === "guide" || action === "cancel_node" || (action === "cancel" && nodeIdOf(args) !== undefined)
        if (userOnly && args["__userConfirmed"] !== true) return { error: "user-only operation refused" }
        if (action === "list") return { workflows: [...workflows.entries()].map(([workflowId, e]) => ({ workflowId, fingerprint: fingerprint(definitionOf(e)), counts: e.snapshot().counts, snapshot: e.snapshot() })) }
        const workflowId = str(args["workflowId"]) ?? str(args["runId"]) ?? str(args["key"]) ?? str(args["id"]) ?? (action === "start" ? `workflow-${++seq}` : toolCtx?.sessionID)
        if (!workflowId) return { error: "workflowId is required" }
        const missing = (): Record<string, unknown> => ({ error: "workflow not found", workflowId })
        if (action === "start") {
          const engine = new DagEngine(definitionNodes(args))
          const errors = engine.validate()
          if (errors.length > 0) return { error: "invalid_definition", workflowId, validation: errors, snapshot: engine.snapshot() }
          await persist(workflowId, engine)
          const driven = await drive(workflowId, engine, args, toolCtx)
          return result(workflowId, engine, { promoted: driven.promoted, executed: driven.executed, execution: driven.execution })
        }
        if (action === "attach") {
          const engine = await load(workflowId); if (!engine) return missing()
          const driven = await drive(workflowId, engine, args, toolCtx)
          await persist(workflowId, engine); return result(workflowId, engine, { promoted: driven.promoted, executed: driven.executed, execution: driven.execution })
        }
        if (action === "snapshot") { const engine = await load(workflowId); return engine ? result(workflowId, engine) : missing() }
        if (action === "wait") {
          const engine = await load(workflowId); if (!engine) return missing()
          const driven = await drive(workflowId, engine, args, toolCtx)
          const snap = engine.snapshot()
          const settled = snap.nodes.length > 0 && snap.nodes.every((n) => n.status !== "pending" && n.status !== "running")
          return result(workflowId, engine, { settled, ready: engine.readyNodes().map((n) => n.id), promoted: driven.promoted, executed: driven.executed, execution: driven.execution })
        }
        if (action === "cancel") {
          const engine = await load(workflowId); if (!engine) return missing()
          const nodeId = nodeIdOf(args)
          if (nodeId) engine.cancel(nodeId); else for (const n of engine.snapshot().nodes) if (n.status !== "completed") engine.cancel(n.id)
          await persist(workflowId, engine); return result(workflowId, engine)
        }
        if (action === "retry" || action === "cancel_node" || action === "send" || action === "guide") {
          const engine = await load(workflowId); if (!engine) return missing()
          const nodeId = nodeIdOf(args)
          if (!nodeId) return { error: "nodeId is required", workflowId }
          const node = engine.getNode(nodeId)
          if (!node) return { error: "node not found", workflowId, nodeId }
          if (action === "retry") {
            engine.retry(nodeId); await persist(workflowId, engine)
            const driven = await drive(workflowId, engine, args, toolCtx)
            await persist(workflowId, engine)
            return result(workflowId, engine, { node: engine.getNode(nodeId), promoted: driven.promoted, executed: driven.executed, execution: driven.execution })
          }
          if (action === "cancel_node") { engine.cancel(nodeId); await persist(workflowId, engine); return result(workflowId, engine, { node: engine.getNode(nodeId) }) }
          const message = str(args["message"]) ?? str(args["text"]) ?? str(args["guide"]) ?? str(args["note"]) ?? ""
          let mode: "revive" | "steer" | "guidance" = "guidance"
          let delivered = false
          let driven: DriveResult | undefined
          if (node.status === "failed" || node.status === "cancelled") { engine.retry(nodeId); mode = "revive" }
          else if (node.status === "running") {
            mode = "steer"
            const steer = resolveSteer(ctx.services?.get("session-runner"))
            if (steer && message.length > 0) {
              try { await steer({ workflowId, nodeId, message, ...(toolCtx?.sessionID ? { sessionID: toolCtx.sessionID } : {}) }); delivered = true }
              catch (err) { return { error: "steer delivery failed", workflowId, nodeId, detail: err instanceof Error ? err.message : String(err) } }
            }
          }
          await persist(workflowId, engine)
          if (mode === "revive") {
            driven = await drive(workflowId, engine, args, toolCtx)
            delivered = driven.executed.some((o) => o.nodeId === nodeId)
            await persist(workflowId, engine)
          }
          return result(workflowId, engine, { nodeId, mode, accepted: true, delivered, message, node: engine.getNode(nodeId), ...(driven ?? {}) })
        }
        if (action === "amend") {
          const engine = await load(workflowId); if (!engine) return missing()
          const raw = args["addNodes"] ?? args["nodes"] ?? (Array.isArray(args["definition"]) ? args["definition"] : isRecord(args["definition"]) ? args["definition"]["nodes"] : undefined)
          const additions = nodeInputs(raw), edges: Array<{ id: string; dependsOn: string[] }> = []
          if (Array.isArray(args["edges"])) for (const item of args["edges"]) {
            if (!isRecord(item)) continue
            const id = str(item["id"]) ?? str(item["nodeId"]); if (id) edges.push({ id, dependsOn: strList(item["dependsOn"] ?? item["deps"]) })
          }
          const edgeNode = nodeIdOf(args); if (edgeNode) edges.push({ id: edgeNode, dependsOn: strList(args["dependsOn"]) })
          for (const add of additions) {
            const cur = engine.getNode(add.id)
            if (cur && (cur.status === "running" || cur.status === "completed") && add.dependsOn && !sameSet(cur.dependsOn, add.dependsOn)) return { error: "amend_running_node", workflowId, nodeId: add.id } }
          for (const edge of edges) {
            const cur = engine.getNode(edge.id)
            if (!cur && !additions.some((a) => a.id === edge.id)) return { error: "node not found", workflowId, nodeId: edge.id }
            if (cur && (cur.status === "running" || cur.status === "completed") && !sameSet(cur.dependsOn, edge.dependsOn)) return { error: "amend_running_node", workflowId, nodeId: edge.id } }
          const graph = new Map<string, readonly string[]>(engine.snapshot().nodes.map((n) => [n.id, n.dependsOn] as const))
          for (const add of additions) graph.set(add.id, add.dependsOn ?? graph.get(add.id) ?? [])
          for (const edge of edges) graph.set(edge.id, edge.dependsOn)
          const errors = graphErrors(graph)
          if (errors.length > 0) return { error: "invalid_definition", workflowId, validation: errors }
          for (const add of additions) { const cur = engine.getNode(add.id); if (!cur) engine.addNode(add); else if (add.dependsOn) engine.setEdge(add.id, add.dependsOn) }
          for (const edge of edges) engine.setEdge(edge.id, edge.dependsOn)
          await persist(workflowId, engine); return result(workflowId, engine, { amended: true })
        }
        return { error: `unknown action: ${action || "(missing)"}` }
      }
      return {
        tools: { workflow: {
          description: "Dependency-frontier DAG workflow tool. Actions: start|attach|snapshot|wait|cancel|list|retry|send|amend (guide aliases send, cancel_node cancels one node). A node is admitted only when every dependsOn node has completed and a concurrency slot is free. Execution runs through the 'session-runner' service when it is registered; without it nodes honestly stay pending (promoted=[], execution='pending') and are never marked running. Cyclic or missing-dependency definitions are refused as invalid_definition. send/amend/guide/cancel_node are USER-ONLY: they require args.__userConfirmed === true, otherwise {error:'user-only operation refused'} and nothing mutates.",
          args: { action: { type: "string" }, workflowId: { type: "string" }, nodeId: { type: "string" }, nodes: { type: "array" }, definition: { type: "object" }, maxConcurrent: { type: "number" }, message: { type: "string" }, __userConfirmed: { type: "boolean" } },
          execute,
        } },
        commands: { "/dag": { template: "Inspect DAG workflows with the workflow tool (action=snapshot or list). Nodes execute only when the session-runner service is registered, otherwise they stay pending. Node send/guide, amendments and cancel_node are user-only." } },
      }
    },
  })
}

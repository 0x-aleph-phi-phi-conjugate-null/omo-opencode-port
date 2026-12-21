import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { HostClient, ToolContext, V1ToolDefinition } from "../src/kernel/host-types.ts"
import type { FeatureContext, StoragePort } from "../src/kernel/micro-feature.ts"
import { createSwarmFeature, SWARM_TOOLS, type SwarmConfig } from "../src/features/swarm.ts"

class MemStorage implements StoragePort {
  readonly map = new Map<string, unknown>()
  async get(key: string): Promise<unknown> { return this.map.get(key) }
  async set(key: string, value: unknown): Promise<void> { this.map.set(key, value) }
  async delete(key: string): Promise<void> { this.map.delete(key) }
}
const client: HostClient = {
  session: { prompt: async () => ({}), promptAsync: async () => ({}), messages: async () => ({}), abort: async () => ({}) },
}
const toolCtx: ToolContext = { sessionID: "ses-1", ask: async () => undefined, abort: () => {} }

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "swarm-port-"))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function makeCtx(
  config: SwarmConfig,
  options: Record<string, unknown> = {},
  deps: { client?: HostClient; inject?: FeatureContext<SwarmConfig>["injector"]["inject"] } = {},
): FeatureContext<SwarmConfig> {
  return {
    log: () => {}, location: { directory: root, worktree: root }, options, config, client: deps.client ?? client,
    storage: new MemStorage(), paths: { agentDir: root, dataDir: root, projectDir: root },
    injector: { inject: deps.inject ?? (async () => ({ status: "dispatched" as const })), isActive: async () => false },
    services: new Map(), deferStartupWork: () => {},
  }
}
async function toolsFor(
  config: SwarmConfig,
  options: Record<string, unknown> = {},
  deps: { client?: HostClient; inject?: FeatureContext<SwarmConfig>["injector"]["inject"] } = {},
): Promise<Record<string, V1ToolDefinition>> {
  const reg = await createSwarmFeature().init(makeCtx(config, options, deps))
  return (reg.tools ?? {}) as Record<string, V1ToolDefinition>
}
async function call(tools: Record<string, V1ToolDefinition>, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t = tools[name]
  if (!t) throw new Error(`missing tool ${name}`)
  return (await t.execute(args, toolCtx)) as Record<string, unknown>
}

describe("swarm microlith gating", () => {
  it("given swarm disabled (default), when any swarm tool is called, then a disabled notice is returned and nothing is written", async () => {
    const tools = await toolsFor({})
    expect(Object.keys(tools).sort()).toEqual([...SWARM_TOOLS].sort())
    const res = await call(tools, "swarm_create", { swarm_id: "s1", goal: "g" })
    expect(res["disabled"]).toBe(true)
    expect(existsSync(join(root, ".omo", "swarm"))).toBe(false)
  })

  it("given swarm nested under options.swarm, when called, then enabled via options fallback", async () => {
    const tools = await toolsFor({}, { swarm: { enabled: true } })
    const res = await call(tools, "swarm_cloud_status", {})
    expect(res["ok"]).toBe(true)
    expect(res["mode"]).toBe("local")
  })
})

describe("swarm captain flow", () => {
  it("given enabled swarm, when create/launch-before-approval/approve/launch/spend-to-cap, then each gate fires in order and state parks", async () => {
    const tools = await toolsFor({ enabled: true })
    const created = await call(tools, "swarm_create", {
      swarm_id: "flow1",
      goal: "audit auth boundaries",
      spend_cap_usd: 10,
      crew_memory_gb: 64,
      allowed_models: ["anthropic/claude-opus-4-5"],
      open_issue_count: 3,
    })
    expect(created["ok"]).toBe(true)
    expect(created["status"]).toBe("awaiting_approval")
    const ask = created["ask"] as { id: string }

    const early = await call(tools, "swarm_launch_crew", {
      swarm_id: "flow1", crew_id: "crew-1", title: "scan", model: "anthropic/claude-opus-4-5",
    })
    expect(early["ok"]).toBe(false)
    expect(String(early["error"])).toContain("awaiting approval")

    const approved = await call(tools, "swarm_ask_answer", {
      swarm_id: "flow1", ask_id: ask.id, status: "approved", actor: "user",
    })
    expect(approved["ok"]).toBe(true)

    const launched = await call(tools, "swarm_launch_crew", {
      swarm_id: "flow1", crew_id: "crew-1", title: "scan", model: "anthropic/claude-opus-4-5",
    })
    expect(launched["ok"]).toBe(true)

    const blockedModel = await call(tools, "swarm_launch_crew", {
      swarm_id: "flow1", crew_id: "crew-2", title: "scan2", model: "openai/gpt-5",
    })
    expect(blockedModel["ok"]).toBe(false)
    expect(String(blockedModel["error"])).toContain("model-not-allowed")

    const spent = await call(tools, "swarm_record_spend", { swarm_id: "flow1", amount_usd: 10 })
    expect(spent["parked"]).toBe(true)

    const status = await call(tools, "swarm_status", { swarm_id: "flow1" })
    expect(status["status"]).toBe("parked")
    const asks = status["openAsks"] as { kind: string }[]
    expect(asks.filter((a) => a.kind === "limit-exhausted")).toHaveLength(1)
  })

  it("given a drive write through the tool, when replayed with the same write_id, then the original version returns", async () => {
    const tools = await toolsFor({ enabled: true })
    await call(tools, "swarm_create", { swarm_id: "flow2", goal: "g", spend_cap_usd: 100 })
    const w1 = await call(tools, "swarm_drive_write", {
      swarm_id: "flow2", path: "briefs/a.md", content: "hello", author: "crew-1", write_id: "w-1",
    })
    const w2 = await call(tools, "swarm_drive_write", {
      swarm_id: "flow2", path: "briefs/a.md", content: "hello again", author: "crew-1", write_id: "w-1",
    })
    expect(w1["version"]).toBe(1)
    expect(w2["replayed"]).toBe(true)
    const read = await call(tools, "swarm_drive_read", { swarm_id: "flow2", path: "briefs/a.md" })
    expect(read["content"]).toBe("hello")
  })

  it("given issue claim race, when two owners claim, then exactly one wins and the loser is named", async () => {
    const tools = await toolsFor({ enabled: true })
    await call(tools, "swarm_create", { swarm_id: "flow3", goal: "g", spend_cap_usd: 100 })
    await call(tools, "swarm_issue_create", { swarm_id: "flow3", issue_id: "i-1", title: "fix auth" })
    const first = await call(tools, "swarm_issue_claim", { swarm_id: "flow3", issue_id: "i-1", owner: "crew-a" })
    const second = await call(tools, "swarm_issue_claim", { swarm_id: "flow3", issue_id: "i-1", owner: "crew-b" })
    expect(first["claimed"]).toBe(true)
    expect(second["claimed"]).toBe(false)
    expect(second["owner"]).toBe("crew-a")
    expect(String(second["refusal"])).toContain("crew-a")
  })

  it("given subagent sibling send, when routed through swarm_send_message, then rejected vertically-only", async () => {
    const tools = await toolsFor({ enabled: true })
    const res = await call(tools, "swarm_send_message", {
      swarm_id: "flow4",
      from_id: "sub-1", from_tier: "subagent", from_tree: "crew-a", from_parent: "crew-a",
      to_id: "sub-2", to_tier: "subagent", to_tree: "crew-a", to_parent: "crew-a",
      body: "hi sibling",
    })
    expect(res["ok"]).toBe(false)
    expect(String(res["error"])).toContain("vertically")
  })

  it("given wake events, when non-urgent then urgent enqueued, then held then immediate; compact read trims to newest 12", async () => {
    const tools = await toolsFor({ enabled: true })
    await call(tools, "swarm_create", { swarm_id: "flow5", goal: "g", spend_cap_usd: 100 })
    const held = await call(tools, "swarm_wake_enqueue", {
      swarm_id: "flow5", thread_id: "crew-1", kind: "complete", summary: "scan done",
    })
    expect(held["verdict"]).toBe("held")
    const urgent = await call(tools, "swarm_wake_enqueue", {
      swarm_id: "flow5", thread_id: "crew-2", kind: "failure", summary: "build broke",
    })
    expect(urgent["verdict"]).toBe("immediate")

    const messages = Array.from({ length: 20 }, (_, i) => ({
      role: "worker",
      text: `m${i}`,
      drive_paths: i === 3 ? ["briefs/old.md"] : [],
    }))
    const read = await call(tools, "swarm_compact_read", { swarm_id: "flow5", title: "crew-1 thread", messages })
    expect(read["omittedCount"]).toBe(8)
    expect((read["messages"] as { text: string }[])[0]?.text).toBe("m8")
    expect(read["drivePaths"]).toEqual(["briefs/old.md"])
  })

  it("given a prompt on launch, when host can create child sessions, then a subagent session is dispatched on the crew model and recorded", async () => {
    const injected: { sessionID: string; text: string }[] = []
    const dispatchClient: HostClient = {
      session: {
        prompt: async () => ({}), promptAsync: async () => ({}), messages: async () => ({}), abort: async () => ({}),
        create: async () => ({ id: "ses-child-1" }),
      },
    }
    const tools = await toolsFor({ enabled: true }, {}, {
      client: dispatchClient,
      inject: async (input) => { injected.push({ sessionID: input.sessionID, text: input.text }); return { status: "dispatched" as const } },
    })
    await call(tools, "swarm_create", { swarm_id: "flow7", goal: "g", spend_cap_usd: 100 })
    const askList = await call(tools, "swarm_ask_list", { swarm_id: "flow7" })
    const ask = (askList["asks"] as { id: string }[])[0]!
    await call(tools, "swarm_ask_answer", { swarm_id: "flow7", ask_id: ask.id, status: "approved", actor: "user" })
    const launched = await call(tools, "swarm_launch_crew", {
      swarm_id: "flow7", crew_id: "crew-1", title: "scan auth", model: "anthropic/claude-opus-4-5", prompt: "audit src/auth.ts",
    })
    expect(launched["childSessionId"]).toBe("ses-child-1")
    expect(injected).toHaveLength(1)
    expect(injected[0]?.sessionID).toBe("ses-child-1")
    expect(injected[0]?.text).toContain("audit src/auth.ts")
    const status = await call(tools, "swarm_status", { swarm_id: "flow7" })
    expect((status["crew"] as { childSessionId?: string }[])[0]?.childSessionId).toBe("ses-child-1")

    // No session.create on the host: launch still succeeds, dispatchError reported.
    const plain = await toolsFor({ enabled: true })
    const fallback = await call(plain, "swarm_launch_crew", {
      swarm_id: "flow7", crew_id: "crew-2", title: "manual", model: "anthropic/claude-opus-4-5", prompt: "audit later",
    })
    expect(fallback["ok"]).toBe(true)
    expect(String(fallback["dispatchError"])).toContain("session.create")
  })

  it("given same-family verifier, when prepare attempted, then refused; different family with control verdict verifies", async () => {
    const tools = await toolsFor({ enabled: true })
    await call(tools, "swarm_create", { swarm_id: "flow6", goal: "g", spend_cap_usd: 100 })
    const bad = await call(tools, "swarm_verify_prepare", {
      swarm_id: "flow6", finding_id: "f-1", title: "auth bypass",
      finder_model: "anthropic/claude-opus-4-5", verifier_model: "anthropic/claude-sonnet-4-5",
      verifier_thread: "verifier-1", reproduction: "curl replay", control: "clean tree stays clean",
    })
    expect(bad["ok"]).toBe(false)
    const rec = await call(tools, "swarm_verify_record", {
      finding_id: "f-1", title: "auth bypass",
      finder_model: "anthropic/claude-opus-4-5", verifier_model: "openai/gpt-5",
      reproduction: "curl replay", control: "clean tree stays clean",
      reproduced: true, control_passed: true,
    })
    expect((rec["verdict"] as { verified: boolean })["verified"]).toBe(true)
  })
})

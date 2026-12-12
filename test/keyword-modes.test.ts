// given / when / then
import { describe, expect, test } from "bun:test"
import type { HostClient } from "../src/kernel/host-types.ts"
import type { FeatureContext, PromptGatePort } from "../src/kernel/micro-feature.ts"
import { PromptGate } from "../src/kernel/prompt-gate.ts"
import { createKeywordModesFeature, createPlannerFeature, detectKeywords } from "../src/features/keyword-modes.ts"
import { loadUltraworkPrompt } from "../src/prompts/ultrawork-prompts.ts"
import { createFakeHost } from "../src/testing/fake-host.ts"

type Handler = (...args: unknown[]) => Promise<unknown>
type InjectCall = { sessionID: string; role?: "system" | "user"; text: string; marker?: string; source: string }

function fakeInjector(): PromptGatePort & { calls: InjectCall[] } {
  const calls: InjectCall[] = []
  return {
    calls,
    async inject(input) { calls.push(input); return { status: "dispatched" } },
    async isActive() { return false },
  }
}
function fakeCtx(injector: PromptGatePort, logs?: Array<[string, Record<string, unknown> | undefined]>): FeatureContext {
  const store = new Map<string, unknown>()
  const client: HostClient = createFakeHost()
  return {
    log: (msg, meta) => { logs?.push([msg, meta]) },
    location: { directory: "/tmp/keyword-modes-test", worktree: "/tmp/keyword-modes-test" },
    options: {},
    config: {},
    client,
    storage: {
      async get(key) { return store.get(key) },
      async set(key, value) { store.set(key, value) },
      async delete(key) { store.delete(key) },
    },
    paths: { agentDir: "/tmp/agent", dataDir: "/tmp/data", projectDir: "/tmp/keyword-modes-test" },
    injector,
    services: new Map(),
    deferStartupWork: () => undefined,
  }
}

function handlerFrom(registration: { hooks?: Array<{ slot: string; handler: unknown }> }, slot: string): Handler {
  const hook = registration.hooks?.find((h) => h.slot === slot)
  if (!hook) throw new Error(`no hook registered for slot ${slot}`)
  return hook.handler as Handler
}

async function chatHandler(injector: PromptGatePort): Promise<Handler> {
  const registration = await createKeywordModesFeature().init(fakeCtx(injector))
  return handlerFrom(registration, "prompt.admission")
}

describe("keyword-modes detector", () => {
  describe("#given plain user text #when detectKeywords runs #then unquoted modes arm and quoted, negated, fenced modes do not", () => {
    test("#then ultrawork and ulw arm", () => {
      expect(detectKeywords("please use ultrawork mode on this")).toEqual(["ultrawork"])
      expect(detectKeywords("go ulw on the fix")).toEqual(["ultrawork"])
    })

    test("#then quoted ultrawork does not arm", () => {
      expect(detectKeywords('"ultrawork please"')).toEqual([])
      expect(detectKeywords('she said "do ultrawork later" and left')).toEqual([])
    })

    test("#then fenced ultrawork does not arm, but text outside the fence does", () => {
      expect(detectKeywords("```\nultrawork\n```")).toEqual([])
      expect(detectKeywords("run a search first\n```\nultrawork\n```")).toEqual(["search"])
    })

    test("#then negated keywords do not arm", () => {
      expect(detectKeywords("don't use ultrawork here")).toEqual([])
      expect(detectKeywords("no search needed")).toEqual([])
      expect(detectKeywords("do not analyze this yet")).toEqual([])
    })

    test("#then search, analyze, team and hyperplan arm", () => {
      expect(detectKeywords("search the repo")).toEqual(["search"])
      expect(detectKeywords("analyze the failure")).toEqual(["analyze"])
      expect(detectKeywords("use team mode")).toEqual(["team"])
      expect(detectKeywords("hyperplan this roadmap")).toEqual(["hyperplan"])
    })
  })
})

describe("keyword-modes feature", () => {
  describe("#given a chat.message handler and user text parts #when the messages arrive #then modes inject through the PromptGate port", () => {
    test("#given ultrawork text #when chat.message runs #then the loaded ultrawork prompt is injected once with a dedupe marker", async () => {
      // given
      const injector = fakeInjector()
      const handler = await chatHandler(injector)
      // when
      await handler({ sessionID: "s1" }, { message: { role: "user", parts: [{ type: "text", text: "please use ultrawork mode" }] } })
      // then
      expect(injector.calls).toHaveLength(1)
      expect(injector.calls[0]?.sessionID).toBe("s1")
      expect(injector.calls[0]?.marker).toBe("keyword-ultrawork")
      expect(injector.calls[0]?.source).toBe("keyword-modes")
      expect(injector.calls[0]?.text).toBe(loadUltraworkPrompt())
    })

    test("#given quoted text #when chat.message runs #then nothing is injected", async () => {
      // given
      const injector = fakeInjector()
      const handler = await chatHandler(injector)
      // when
      await handler({ sessionID: "s1" }, { message: { role: "user", parts: [{ type: "text", text: '"ultrawork please"' }] } })
      // then
      expect(injector.calls).toHaveLength(0)
    })

    test("#given fenced text #when chat.message runs #then nothing is injected", async () => {
      // given
      const injector = fakeInjector()
      const handler = await chatHandler(injector)
      // when
      await handler({ sessionID: "s1" }, { message: { role: "user", parts: [{ type: "text", text: "```\nultrawork\n```" }] } })
      // then
      expect(injector.calls).toHaveLength(0)
    })

    test("#given the real PromptGate #when the same keyword arrives twice #then the marker dedupes to one dispatch", async () => {
      // given
      const host = createFakeHost()
      const gate = new PromptGate(host, { postDispatchHoldMs: 0 })
      const handler = await chatHandler(gate)
      const message = { message: { role: "user", parts: [{ type: "text", text: "use ultrawork" }] } }
      // when
      await handler({ sessionID: "s1" }, message)
      await handler({ sessionID: "s1" }, message)
      // then
      expect(host.prompts).toHaveLength(1)
    })

    test("#given a throwing ultrawork loader #when chat.message runs #then nothing is injected, the error is logged, and other modes still arm", async () => {
      // given
      const injector = fakeInjector()
      const logs: Array<[string, Record<string, unknown> | undefined]> = []
      const registration = await createKeywordModesFeature({
        loadUltraworkPrompt: () => { throw new Error("ultrawork prompt missing") },
      }).init(fakeCtx(injector, logs))
      const handler = handlerFrom(registration, "prompt.admission")
      // when
      await handler({ sessionID: "s1" }, { message: { role: "user", parts: [{ type: "text", text: "please use ultrawork and search" }] } })
      // then
      expect(injector.calls.map((c) => c.marker)).toEqual(["keyword-search"])
      expect(logs).toContainEqual(["keyword-modes: ultrawork prompt loader failed; ultrawork mode not armed", { error: "ultrawork prompt missing" }])
    })

    test("#given an assistant message #when chat.message runs #then its text does not arm a mode", async () => {
      // given
      const injector = fakeInjector()
      const handler = await chatHandler(injector)
      // when
      await handler({ sessionID: "s1" }, { message: { role: "assistant", parts: [{ type: "text", text: "ultrawork" }] } })
      // then
      expect(injector.calls).toHaveLength(0)
    })
  })

  test("#then the feature provides keywords and claims no tools", () => {
    const feature = createKeywordModesFeature()
    expect(feature.name).toBe("keyword-modes")
    expect(feature.provides).toEqual(["keywords"])
    expect(feature.claims?.tools).toEqual([])
  })
})

describe("planner md-only guard", () => {
  describe("#given a planner tool.before guard #when write and edit calls arrive #then non-markdown paths are blocked and markdown paths pass", () => {
    async function guard(): Promise<Handler> {
      const registration = await createPlannerFeature().init(fakeCtx(fakeInjector()))
      return handlerFrom(registration, "tool.before")
    }

    test("#then a planner write to a .ts path is blocked", async () => {
      // given
      const handler = await guard()
      // when / then
      await expect(handler({ tool: "write", sessionID: "s1", agent: "planner" }, { args: { filePath: "src/plan.ts" } })).rejects.toThrow(/md-only/)
    })

    test("#then a planner edit to a .ts path is blocked", async () => {
      // given
      const handler = await guard()
      // when / then
      await expect(handler({ tool: "edit", sessionID: "s1", agent: "planner" }, { args: { path: "src/code.ts" } })).rejects.toThrow(/md-only/)
    })

    test("#then a planner write to a .md path is allowed", async () => {
      // given
      const handler = await guard()
      // when / then
      await expect(handler({ tool: "write", sessionID: "s1", agent: "planner" }, { args: { filePath: "docs/plan.md" } })).resolves.toBeUndefined()
    })

    test("#then a non-planner write to a .ts path is allowed and planner reads are allowed", async () => {
      // given
      const handler = await guard()
      // when / then
      await expect(handler({ tool: "write", sessionID: "s1", agent: "sisyphus" }, { args: { filePath: "src/code.ts" } })).resolves.toBeUndefined()
      await expect(handler({ tool: "read", sessionID: "s1", agent: "planner" }, { args: { filePath: "src/code.ts" } })).resolves.toBeUndefined()
    })

    test("#then the planner feature claims the planner agent", async () => {
      // given
      const feature = createPlannerFeature()
      const registration = await feature.init(fakeCtx(fakeInjector()))
      // when / then
      expect(feature.claims?.agents).toEqual(["planner"])
      expect(Object.keys(registration.agents ?? {})).toContain("planner")
    })
  })
})

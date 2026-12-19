// given / when / then
import { describe, expect, test } from "bun:test"
import { createAgentUsageReminderFeature } from "../src/features/agent-usage-reminder.ts"
import type { FeatureContext, Registration } from "../src/kernel/micro-feature.ts"

function makeCtx(): FeatureContext {
  const store = new Map<string, unknown>()
  return {
    log: () => {},
    location: { directory: "/tmp/project", worktree: "/tmp/project" },
    options: {},
    config: {},
    client: {
      session: {
        async prompt() {
          return {}
        },
        async promptAsync() {
          return {}
        },
        async messages() {
          return {}
        },
        async abort() {
          return {}
        },
      },
    } as unknown as FeatureContext["client"],
    storage: {
      async get(key: string) {
        return store.get(key)
      },
      async set(key: string, value: unknown) {
        store.set(key, value)
      },
      async delete(key: string) {
        store.delete(key)
      },
    },
    paths: { agentDir: "/tmp/agent", dataDir: "/tmp/data", projectDir: "/tmp/project" },
    injector: {
      async inject() {
        return { status: "dispatched" as const }
      },
      async isActive() {
        return false
      },
    },
    services: new Map(),
    deferStartupWork: () => {},
  }
}

type AnyHandler = (...args: never[]) => unknown

function hookOf(reg: Registration, slot: string): AnyHandler {
  const handler = reg.hooks?.find((h) => h.slot === slot)?.handler
  if (!handler) throw new Error(`missing ${slot} hook`)
  return handler as unknown as AnyHandler
}

async function admit(reg: Registration, sessionID: string, agent: string): Promise<void> {
  await hookOf(reg, "prompt.admission")({ sessionID, agent } as never, { message: {} } as never)
}

async function afterTool(
  reg: Registration,
  tool: string,
  sessionID: string,
): Promise<Record<string, unknown>> {
  const output: Record<string, unknown> = { output: "result" }
  await hookOf(reg, "tool.after")({ tool, sessionID } as never, output as never)
  return output
}

describe("agent-usage-reminder", () => {
  test("#given orchestrator direct search #when tool.after runs #then reminder appended up to 3 times", async () => {
    const reg = await createAgentUsageReminderFeature().init(makeCtx())
    await admit(reg, "s1", "sisyphus")
    for (let i = 0; i < 3; i++) {
      const out = await afterTool(reg, "grep", "s1")
      expect(String(out["output"])).toContain("[Agent Usage Reminder]")
    }
    const fourth = await afterTool(reg, "grep", "s1")
    expect(String(fourth["output"])).toBe("result")
  })

  test("#given session already delegated via task #when search runs #then no reminder", async () => {
    const reg = await createAgentUsageReminderFeature().init(makeCtx())
    await admit(reg, "s1", "sisyphus")
    await afterTool(reg, "task", "s1")
    const out = await afterTool(reg, "glob", "s1")
    expect(String(out["output"])).toBe("result")
  })

  test("#given subagent direct search #when tool.after runs #then no reminder", async () => {
    const reg = await createAgentUsageReminderFeature().init(makeCtx())
    await admit(reg, "s1", "explore")
    const out = await afterTool(reg, "grep", "s1")
    expect(String(out["output"])).toBe("result")
  })

  test("#given non-target tool #when tool.after runs #then output untouched", async () => {
    const reg = await createAgentUsageReminderFeature().init(makeCtx())
    await admit(reg, "s1", "sisyphus")
    const out = await afterTool(reg, "read", "s1")
    expect(String(out["output"])).toBe("result")
  })

  test("#given reminder text #when checked #then mutation-scoping guidance present", async () => {
    const reg = await createAgentUsageReminderFeature().init(makeCtx())
    await admit(reg, "s1", "atlas")
    const out = await afterTool(reg, "webfetch", "s1")
    expect(String(out["output"])).toContain("serialize write agents")
  })
})

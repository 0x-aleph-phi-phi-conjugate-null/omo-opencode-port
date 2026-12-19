// given / when / then
import { describe, expect, test } from "bun:test"
import {
  createNoSisyphusGptFeature,
  isGptNativeSisyphusModel,
  nativeSisyphusGptVariant,
} from "../src/features/no-sisyphus-gpt.ts"
import type { FeatureContext, Registration } from "../src/kernel/micro-feature.ts"

interface ToastCall {
  body: { title: string; message: string; variant: string; duration: number }
}

function makeCtx(toasts: ToastCall[], logs: string[]): FeatureContext {
  return {
    log: (msg: string) => {
      logs.push(msg)
    },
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
      tui: {
        async showToast(input: ToastCall) {
          toasts.push(input)
          return {}
        },
      },
    } as unknown as FeatureContext["client"],
    storage: {
      async get() {
        return undefined
      },
      async set() {},
      async delete() {},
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

async function runAdmission(
  reg: Registration,
  input: Record<string, unknown>,
  output: Record<string, unknown>,
): Promise<void> {
  await hookOf(reg, "prompt.admission")(input as never, output as never)
}

describe("no-sisyphus-gpt guard", () => {
  test("#given sisyphus on gpt-5.5 #when admitted #then variant pinned medium", async () => {
    const toasts: ToastCall[] = []
    const reg = await createNoSisyphusGptFeature().init(makeCtx(toasts, []))
    const input = { sessionID: "s1", agent: "sisyphus", model: { providerID: "openai", modelID: "gpt-5.5" } }
    const output: Record<string, unknown> = { message: {} }
    await runAdmission(reg, input, output)
    expect((output["message"] as Record<string, unknown>)["variant"]).toBe("medium")
    expect(input["agent"]).toBe("sisyphus")
    expect(toasts).toHaveLength(0)
  })

  test("#given sisyphus on gpt-6 #when admitted #then variant pinned high", async () => {
    const reg = await createNoSisyphusGptFeature().init(makeCtx([], []))
    const output: Record<string, unknown> = { message: {} }
    await runAdmission(
      reg,
      { sessionID: "s1", agent: "sisyphus", model: { providerID: "openai", modelID: "gpt-6-sol" } },
      output,
    )
    expect((output["message"] as Record<string, unknown>)["variant"]).toBe("high")
  })

  test("#given sisyphus on gpt-5.6-sol #when admitted #then chain variant medium", async () => {
    const reg = await createNoSisyphusGptFeature().init(makeCtx([], []))
    const output: Record<string, unknown> = { message: {} }
    await runAdmission(
      reg,
      { sessionID: "s1", agent: "sisyphus", model: { providerID: "openai", modelID: "gpt-5.6-sol" } },
      output,
    )
    expect((output["message"] as Record<string, unknown>)["variant"]).toBe("medium")
  })

  test("#given sisyphus on older gpt #when admitted #then redirected to hephaestus with toast", async () => {
    const toasts: ToastCall[] = []
    const reg = await createNoSisyphusGptFeature().init(makeCtx(toasts, []))
    const input = { sessionID: "s1", agent: "sisyphus", model: { providerID: "openai", modelID: "gpt-4o" } }
    const output: Record<string, unknown> = { message: {} }
    await runAdmission(reg, input, output)
    expect(input["agent"]).toBe("hephaestus")
    expect((output["message"] as Record<string, unknown>)["agent"]).toBe("hephaestus")
    expect(toasts).toHaveLength(1)
    expect(toasts[0]!.body.title).toBe("NEVER Use Sisyphus with GPT")
  })

  test("#given sisyphus on older gpt without hephaestus registered #when admitted #then kept with unavailable toast", async () => {
    const toasts: ToastCall[] = []
    const reg = await createNoSisyphusGptFeature().init(makeCtx(toasts, []))
    await hookOf(reg, "contributions")({ agent: { sisyphus: {} } } as never)
    const input = { sessionID: "s1", agent: "sisyphus", model: { providerID: "openai", modelID: "gpt-4o" } }
    const output: Record<string, unknown> = { message: {} }
    await runAdmission(reg, input, output)
    expect(input["agent"]).toBe("sisyphus")
    expect(toasts).toHaveLength(1)
    expect(toasts[0]!.body.message).toContain("not available in this session")
  })

  test("#given hephaestus on older gpt #when admitted #then untouched", async () => {
    const toasts: ToastCall[] = []
    const reg = await createNoSisyphusGptFeature().init(makeCtx(toasts, []))
    const input = { sessionID: "s1", agent: "hephaestus", model: { providerID: "openai", modelID: "gpt-4o" } }
    const output: Record<string, unknown> = { message: {} }
    await runAdmission(reg, input, output)
    expect(input["agent"]).toBe("hephaestus")
    expect(output["message"]).toEqual({})
    expect(toasts).toHaveLength(0)
  })

  test("#given sisyphus on claude #when admitted #then untouched", async () => {
    const toasts: ToastCall[] = []
    const reg = await createNoSisyphusGptFeature().init(makeCtx(toasts, []))
    const output: Record<string, unknown> = { message: {} }
    await runAdmission(
      reg,
      { sessionID: "s1", agent: "sisyphus", model: { providerID: "anthropic", modelID: "claude-opus" } },
      output,
    )
    expect(output["message"]).toEqual({})
    expect(toasts).toHaveLength(0)
  })

  test("#given preset variant #when native gpt admitted #then variant preserved", async () => {
    const reg = await createNoSisyphusGptFeature().init(makeCtx([], []))
    const output: Record<string, unknown> = { message: { variant: "low" } }
    await runAdmission(
      reg,
      { sessionID: "s1", agent: "sisyphus", model: { providerID: "openai", modelID: "gpt-6-sol" } },
      output,
    )
    expect((output["message"] as Record<string, unknown>)["variant"]).toBe("low")
  })

  test("#given model family helpers #when classified #then native set matches upstream", () => {
    expect(isGptNativeSisyphusModel("gpt-5.4")).toBe(true)
    expect(isGptNativeSisyphusModel("gpt-5.3-codex")).toBe(true)
    expect(isGptNativeSisyphusModel("gpt-5.6-sol")).toBe(true)
    expect(isGptNativeSisyphusModel("gpt-4o")).toBe(false)
    expect(nativeSisyphusGptVariant({ providerID: "openai", modelID: "gpt-5.5" })).toBe("medium")
    expect(nativeSisyphusGptVariant({ providerID: "openai", modelID: "gpt-6-sol" })).toBe("high")
    expect(nativeSisyphusGptVariant({ providerID: "other", modelID: "gpt-5.6-sol" })).toBe("medium")
  })
})

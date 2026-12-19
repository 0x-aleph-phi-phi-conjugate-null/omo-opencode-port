// given / when / then
import { describe, expect, test } from "bun:test"
import {
  allowedProvidersRefusal,
  disallowedProvider,
  isProviderAllowed,
  modelProvider,
  parseAllowedProviders,
  readAllowedProvidersFrom,
} from "../src/kernel/allowed-providers.ts"
import {
  createFallbackFeature,
  parseFallbackConfig,
  type SwitchModelInput,
} from "../src/features/fallback-isolation.ts"
import type { FeatureContext, Registration } from "../src/kernel/micro-feature.ts"

describe("allowed-providers kernel helpers", () => {
  test("#given provider/model selectors #when provider extracted #then gateway prefix wins", () => {
    expect(modelProvider("anthropic/claude-opus")).toBe("anthropic")
    expect(modelProvider("opengateway/deepseek/deepseek-v4-pro")).toBe("opengateway")
    expect(modelProvider("no-provider-model")).toBe("")
  })

  test("#given allowlist #when checked #then unlisted and providerless refused, unset allows all", () => {
    const allowed = ["anthropic"]
    expect(isProviderAllowed("anthropic/claude-opus", allowed)).toBe(true)
    expect(isProviderAllowed("openai/gpt-5.5", allowed)).toBe(false)
    expect(disallowedProvider("openai/gpt-5.5", allowed)).toBe("openai")
    expect(isProviderAllowed("openai/gpt-5.5", undefined)).toBe(true)
    expect(isProviderAllowed("bare-model", allowed)).toBe(false)
  })

  test("#given raw setting values #when parsed #then absent stays unset and malformed fails closed", () => {
    expect(parseAllowedProviders(undefined)).toBeUndefined()
    expect(parseAllowedProviders(["anthropic", " openai "])).toEqual(["anthropic", "openai"])
    expect(parseAllowedProviders([])).toEqual([])
    expect(parseAllowedProviders("anthropic")).toEqual([])
    expect(parseAllowedProviders([42])).toEqual([])
    expect(parseAllowedProviders(null)).toEqual([])
  })

  test("#given task block in options #when read #then allowedProviders extracted", () => {
    expect(readAllowedProvidersFrom({ task: { allowedProviders: ["anthropic"] } })).toEqual(["anthropic"])
    expect(readAllowedProvidersFrom({ task: {} })).toBeUndefined()
    expect(readAllowedProvidersFrom(undefined)).toBeUndefined()
  })

  test("#given refusal text #when built #then names provider model and setting", () => {
    const text = allowedProvidersRefusal("openai/gpt-5.5", ["anthropic"])
    expect(text).toContain('"openai"')
    expect(text).toContain("gpt-5.5")
    expect(text).toContain("task.allowedProviders")
    expect(text).toContain('"anthropic"')
  })
})

interface CtxOverrides {
  client?: FeatureContext["client"]
  options?: Record<string, unknown>
}

function makeCtx(overrides: CtxOverrides = {}): FeatureContext {
  return {
    log: () => {},
    location: { directory: "/tmp/project", worktree: "/tmp/project" },
    options: overrides.options ?? {},
    config: {},
    client:
      overrides.client ??
      ({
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
      } as unknown as FeatureContext["client"]),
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

function clientWithParent(parentID: string | undefined): FeatureContext["client"] {
  return {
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
      async get() {
        return parentID ? { id: "child-1", parentID } : { id: "root-1" }
      },
    },
  } as unknown as FeatureContext["client"]
}

type AnyHandler = (...args: never[]) => unknown

function hookOf(reg: Registration, slot: string): AnyHandler {
  const handler = reg.hooks?.find((h) => h.slot === slot)?.handler
  if (!handler) throw new Error(`missing ${slot} hook`)
  return handler as unknown as AnyHandler
}

const paramsInputFor = (sessionID: string, providerID: string, modelID: string) => ({
  sessionID,
  model: { providerID, id: modelID },
})

describe("fallback allowlist enforcement (chat.params gate)", () => {
  test("#given delegated child on disallowed provider #when params run #then refused before dispatch", async () => {
    const reg = await createFallbackFeature({ allowedProviders: ["anthropic"] }).init(
      makeCtx({ client: clientWithParent("parent-1") }),
    )
    const handler = hookOf(reg, "request.context.params")
    await expect(
      handler(paramsInputFor("child-1", "openai", "gpt-5.5") as never, { options: {} } as never),
    ).rejects.toThrow(/task\.allowedProviders/)
  })

  test("#given delegated child on allowed provider #when params run #then passes", async () => {
    const reg = await createFallbackFeature({ allowedProviders: ["anthropic"] }).init(
      makeCtx({ client: clientWithParent("parent-1") }),
    )
    const handler = hookOf(reg, "request.context.params")
    await handler(paramsInputFor("child-1", "anthropic", "claude-opus") as never, { options: {} } as never)
  })

  test("#given root session on disallowed provider #when params run #then passes (gate is for delegated children)", async () => {
    const reg = await createFallbackFeature({ allowedProviders: ["anthropic"] }).init(
      makeCtx({ client: clientWithParent(undefined) }),
    )
    const handler = hookOf(reg, "request.context.params")
    await handler(paramsInputFor("root-1", "openai", "gpt-5.5") as never, { options: {} } as never)
  })

  test("#given allowlist unset #when params run #then no gate hook registered beyond params config", async () => {
    const reg = await createFallbackFeature().init(makeCtx())
    expect(reg.hooks?.some((h) => h.slot === "request.context.params")).toBe(false)
  })

  test("#given malformed allowlist in options #when params run on child #then fail-closed refusal", async () => {
    const reg = await createFallbackFeature().init(
      makeCtx({
        client: clientWithParent("parent-1"),
        options: { task: { allowedProviders: "anthropic" } },
      }),
    )
    const handler = hookOf(reg, "request.context.params")
    await expect(
      handler(paramsInputFor("child-1", "anthropic", "claude-opus") as never, { options: {} } as never),
    ).rejects.toThrow(/task\.allowedProviders/)
  })
})

describe("fallback chain filtering + rung reasoning", () => {
  test("#given chain with disallowed rung #when error advances #then allowed rung chosen and its reasoning kept", async () => {
    const switched: SwitchModelInput[] = []
    const feature = createFallbackFeature({
      allowedProviders: ["anthropic"],
      switchModel: async (input: SwitchModelInput) => {
        switched.push(input)
        return {}
      },
    })
    const parsed = parseFallbackConfig({
      chains: {
        sisyphus: [
          "openai/gpt-5.5",
          { model: "anthropic/claude-opus", reasoning: "high" },
          "anthropic/claude-sonnet",
        ],
      },
    })
    const ctx = makeCtx({ client: clientWithParent(undefined) })
    ;(ctx as { config: unknown }).config = parsed
    const reg = await feature.init(ctx)
    const eventHandler = hookOf(reg, "event")
    await eventHandler({
      event: {
        type: "session.error",
        sessionID: "ses-1",
        properties: { providerID: "openai", modelID: "gpt-5.5", agent: "sisyphus" },
      },
    } as never)
    expect(switched).toHaveLength(1)
    expect(switched[0]!.toModelID).toBe("anthropic/claude-opus")

    // Next params request for that session carries the rung's reasoning.
    const output: Record<string, unknown> = { options: {} }
    await hookOf(reg, "request.context.params")(
      paramsInputFor("ses-1", "anthropic", "claude-opus") as never,
      output as never,
    )
    const options = output["options"] as Record<string, unknown>
    expect(options["effort"]).toBe("high")
  })
})

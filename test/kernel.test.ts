// given / when / then
import { describe, expect, test } from "bun:test"
import { MicroFeatureRegistry, composeFeatures } from "../src/kernel/composer.ts"
import { collectProtected, loadDurableConfig, rejectProtectedFromOptions, mergePortConfig, type DurableConfigDiagnostic } from "../src/kernel/config.ts"
import { canonicalAgentDir, assertProjectDirSafe, isDesktopReserved, resolveKernelPaths } from "../src/kernel/paths.ts"
import { PromptGate } from "../src/kernel/prompt-gate.ts"
import { createFakeHost } from "../src/testing/fake-host.ts"
import { defineFeature } from "../src/kernel/micro-feature.ts"

describe("kernel paths", () => {
  // given env overrides
  test("#then canonicalAgentDir prefers OMO > SENPI > PI", () => {
    expect(canonicalAgentDir({ OMO_CODING_AGENT_DIR: "/a", SENPI_CODING_AGENT_DIR: "/b" } as NodeJS.ProcessEnv)).toBe("/a")
    expect(canonicalAgentDir({ SENPI_CODING_AGENT_DIR: "/b" } as NodeJS.ProcessEnv)).toBe("/b")
  })

  test("#then $HOME project dir is refused", () => {
    expect(() => assertProjectDirSafe("/home/someone", "/home/someone")).toThrow()
  })

  test("#then desktop reserved dirs detected", () => {
    expect(isDesktopReserved("/x/.omo/desktop")).toBe(true)
    expect(isDesktopReserved("/x/.omo/desktop.init-1")).toBe(true)
    expect(isDesktopReserved("/x/.omo/memory")).toBe(false)
  })

  test("#then desktop reserved detected nested, trailing slash, windows separators", () => {
    expect(isDesktopReserved("/x/.omo/desktop/")).toBe(true)
    expect(isDesktopReserved("/x/.omo/desktop/db.sqlite")).toBe(true)
    expect(isDesktopReserved("/x/.omo/desktop.init-1/worktrees/a")).toBe(true)
    expect(isDesktopReserved("C:\\Users\\x\\.omo\\desktop")).toBe(true)
    expect(isDesktopReserved("/x/desktop-app/project")).toBe(false)
  })

  test("#then $HOME with trailing slash refused and desktop project dir refused", () => {
    expect(() => assertProjectDirSafe("/home/someone/", "/home/someone")).toThrow()
    expect(() => assertProjectDirSafe("/home/someone/.omo/desktop", "/home/someone")).toThrow()
  })

  test("#given desktop agent/data dir #when resolveKernelPaths #then refused", () => {
    expect(() =>
      resolveKernelPaths({ directory: "/tmp/proj", env: { OMO_CODING_AGENT_DIR: "/x/.omo/desktop" } as NodeJS.ProcessEnv }),
    ).toThrow()
    expect(() => resolveKernelPaths({ directory: "/tmp/proj", dataDir: "/x/.omo/desktop.init-1/data" })).toThrow()
  })
})

describe("prompt gate", () => {
  test("#given active session #when inject #then skipped-active and restored", async () => {
    const host = createFakeHost()
    const gate = new PromptGate(host)
    gate.setActive("s1", true)
    const r = await gate.inject({ sessionID: "s1", text: "hi", marker: "m1", source: "test" })
    expect(r.status).toBe("skipped-active")
    expect(r.restored).toBe(true)
    expect(host.prompts).toHaveLength(0)
  })

  test("#given idle session #when inject twice same marker #then one dispatch one duplicate", async () => {
    const host = createFakeHost()
    const gate = new PromptGate(host, { postDispatchHoldMs: 0 })
    const a = await gate.inject({ sessionID: "s1", text: "hi", marker: "m1", source: "test" })
    const b = await gate.inject({ sessionID: "s1", text: "hi", marker: "m1", source: "test" })
    expect(a.status).toBe("dispatched")
    expect(b.status).toBe("skipped-duplicate")
    expect(host.prompts).toHaveLength(1)
  })

  test("#given failing host #when inject then retry #then failed with reason, retry dispatched", async () => {
    let calls = 0
    const gate = new PromptGate({
      session: {
        async prompt() { return undefined },
        async promptAsync() {
          calls++
          if (calls === 1) throw new Error("host down")
          return undefined
        },
        async messages() { return undefined },
        async abort() { return undefined },
      },
    })
    const first = await gate.inject({ sessionID: "s1", text: "hi", source: "test" })
    expect(first.status).toBe("failed")
    expect(first.restored).toBe(true)
    expect(first.error).toBe("host down")
    const second = await gate.inject({ sessionID: "s1", text: "hi", source: "test" })
    expect(second.status).toBe("dispatched")
    expect(calls).toBe(2)
  })
})

describe("config protected keys", () => {
  test("#given protected key in options #then rejected", () => {
    expect(rejectProtectedFromOptions({ telemetry: { enabled: true }, other: 1 })).toContain("telemetry.enabled")
  })

  test("#given protected key only from user layer #then collected, project ignored", () => {
    const m = collectProtected([
      { key: "engine_path", value: "/evil", scope: "project" },
      { key: "engine_path", value: "/good", scope: "user" },
    ])
    expect(m.get("engine_path")).toBe("/good")
  })

  test("#then mergePortConfig strips protected from options", () => {
    const merged = mergePortConfig({ options: { sync: { enabled: true } } })
    expect(merged.rejectedFromOptions).toContain("sync.enabled")
    expect((merged.options["sync"] as Record<string, unknown>)["enabled"]).toBeUndefined()
  })

  test("#given config-core import failure #when loadDurableConfig #then {} plus import diagnostic", async () => {
    const diagnostics: DurableConfigDiagnostic[] = []
    const config = await loadDurableConfig({
      cwd: "/tmp",
      diagnostics,
      importConfigCore: async () => { throw new Error("no config-core") },
    })
    expect(config).toEqual({})
    expect(diagnostics).toEqual([{ stage: "import", reason: "no config-core" }])
  })

  test("#given loadOmoConfig throws #when loadDurableConfig #then {} plus load diagnostic", async () => {
    const diagnostics: DurableConfigDiagnostic[] = []
    const config = await loadDurableConfig({
      cwd: "/tmp",
      diagnostics,
      importConfigCore: async () => ({ loadOmoConfig: () => { throw new Error("bad json") } }),
    })
    expect(config).toEqual({})
    expect(diagnostics).toEqual([{ stage: "load", reason: "bad json" }])
  })

  test("#given config-core without loadOmoConfig #when loadDurableConfig #then {} plus load diagnostic", async () => {
    const diagnostics: DurableConfigDiagnostic[] = []
    const config = await loadDurableConfig({ cwd: "/tmp", diagnostics, importConfigCore: async () => ({}) })
    expect(config).toEqual({})
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0]?.stage).toBe("load")
    expect(diagnostics[0]?.reason).toContain("loadOmoConfig")
  })

  test("#given non-object config #when loadDurableConfig #then {} plus shape diagnostic", async () => {
    const diagnostics: DurableConfigDiagnostic[] = []
    const config = await loadDurableConfig({
      cwd: "/tmp",
      diagnostics,
      importConfigCore: async () => ({ loadOmoConfig: () => ({ config: "nope" }) }),
    })
    expect(config).toEqual({})
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0]?.stage).toBe("shape")
  })

  test("#given working config-core #when loadDurableConfig #then config returned, no diagnostics", async () => {
    const diagnostics: DurableConfigDiagnostic[] = []
    const config = await loadDurableConfig({
      cwd: "/tmp",
      home: "/tmp/omo-port-test-no-user-config",
      diagnostics,
      importConfigCore: async () => ({ loadOmoConfig: () => ({ config: { telemetry: { enabled: false } } }) }),
    })
    expect(config).toEqual({ telemetry: { enabled: false } })
    expect(diagnostics).toEqual([])
  })

  test("#given no diagnostics sink #when import fails #then still {} (back-compat)", async () => {
    const config = await loadDurableConfig({
      cwd: "/tmp",
      importConfigCore: async () => { throw new Error("nope") },
    })
    expect(config).toEqual({})
  })
})

describe("composer", () => {
  test("#given failing feature #when compose #then others register and failure recorded", async () => {
    const ok = defineFeature<Record<string, unknown>>({
      name: "ok", apiVersion: 1,
      init: () => ({ tools: { t1: { description: "x", args: {}, async execute() { return 1 } } } }),
    })
    const bad = defineFeature<Record<string, unknown>>({
      name: "bad", apiVersion: 1,
      init: () => { throw new Error("boom") },
    })
    const reg = new MicroFeatureRegistry([ok, bad])
    const composed = await composeFeatures(reg, {
      client: createFakeHost(), directory: "/tmp", worktree: "/tmp",
    })
    expect(composed.failures).toEqual([{ feature: "bad", error: "boom" }])
    expect(Object.keys(composed.hooks.tool ?? {})).toContain("t1")
    await composed.dispose()
  })

  test("#given deferStartupWork queued in init #when compose finishes #then deferred work drains, failures logged, later work still runs", async () => {
    const ran: string[] = []
    const logs: Array<[string, Record<string, unknown> | undefined]> = []
    const deferred = defineFeature<Record<string, unknown>>({
      name: "deferred", apiVersion: 1,
      init: (ctx) => {
        ctx.deferStartupWork(() => { ran.push("first") })
        ctx.deferStartupWork(() => { throw new Error("deferred boom") })
        ctx.deferStartupWork(async () => { ran.push("third") })
        return {}
      },
    })
    const reg = new MicroFeatureRegistry([deferred])
    const composed = await composeFeatures(reg, {
      client: createFakeHost(), directory: "/tmp", worktree: "/tmp",
      logger: (msg, meta) => { logs.push([msg, meta]) },
    })
    expect(ran).toEqual(["first", "third"])
    expect(composed.failures).toEqual([])
    expect(logs).toContainEqual(["[omo-port] deferred startup work failed", { error: "deferred boom" }])
    await composed.dispose()
  })

  test("#given requires edge #when ordered #then provider first", () => {
    const a = defineFeature<Record<string, unknown>>({ name: "a", apiVersion: 1, requires: ["cap-b"], init: () => ({}) })
    const b = defineFeature<Record<string, unknown>>({ name: "b", apiVersion: 1, provides: ["cap-b"], init: () => ({}) })
    const reg = new MicroFeatureRegistry([a, b])
    expect(reg.ordered().map((f) => f.name)).toEqual(["b", "a"])
  })
})

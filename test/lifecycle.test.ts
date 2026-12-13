import { describe, expect, it } from "bun:test"
import { runCli } from "../src/cli/main.ts"
import { CHECKS, createLifecycleFeature, runDoctor, setupPlan, updatePlan, type DoctorDeps, type DoctorReport } from "../src/features/lifecycle.ts"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"
import { createFakeHost } from "../src/testing/fake-host.ts"

const passingDeps: DoctorDeps = { censusNames: ["doctor", "grep"], skillsStaged: true, engineAvailable: true, configValid: true, credentialStoreAvailable: true }

function checkById(report: DoctorReport, id: string): DoctorReport["checks"][number] {
  const found = report.checks.find((check) => check.id === id)
  if (!found) throw new Error(`missing doctor check: ${id}`)
  return found
}

function makeContext(services: Map<string, unknown>): FeatureContext {
  return {
    log: () => {},
    location: { directory: "/tmp/project", worktree: "/tmp/project" },
    options: {},
    config: {},
    client: createFakeHost(),
    storage: { async get() { return undefined }, async set() {}, async delete() {} },
    paths: { agentDir: "/tmp/agent", dataDir: "/tmp/agent/opencode-port", projectDir: "/tmp/project" },
    injector: { async inject() { return { status: "dispatched" } }, async isActive() { return false } },
    services,
    deferStartupWork: () => {},
  }
}

type ToolExecute = (args: Record<string, unknown>, ctx: { sessionID: string }) => Promise<unknown>

function toolExecute(tools: Record<string, unknown> | undefined, name: string): ToolExecute {
  const tool = tools?.[name]
  if (typeof tool !== "object" || tool === null || !("execute" in tool)) throw new Error(`missing tool: ${name}`)
  const execute = (tool as { execute: unknown }).execute
  if (typeof execute !== "function") throw new Error(`tool has no execute: ${name}`)
  return execute as ToolExecute
}

describe("lifecycle doctor", () => {
  it("#given passing deps #when runDoctor runs #then every check passes and ok is true", () => {
    const report = runDoctor(passingDeps)
    expect(report.checks.map((c) => c.id)).toEqual(CHECKS.map((c) => c.id))
    expect(report.checks.every((c) => c.status === "pass")).toBe(true)
    expect(report.ok).toBe(true)
  })

  it("#given invalid config and a missing engine #when runDoctor runs #then config-valid and engine-probe fail by id", () => {
    const report = runDoctor({ ...passingDeps, configValid: false, engineAvailable: false })
    expect(checkById(report, "config-valid").status).toBe("fail")
    expect(checkById(report, "engine-probe").status).toBe("fail")
    expect(report.ok).toBe(false)
  })

  it("#given no credential store #when runDoctor runs #then credential-store warns without failing ok", () => {
    const report = runDoctor({ ...passingDeps, credentialStoreAvailable: false })
    expect(checkById(report, "credential-store").status).toBe("warn")
    expect(report.ok).toBe(true)
  })

  it("#given a census containing a legacy excluded name #when runDoctor runs #then exclusions-absent fails", () => {
    const report = runDoctor({ ...passingDeps, censusNames: ["grep", "omo_browser_bridge_search"] })
    expect(checkById(report, "exclusions-absent").status).toBe("fail")
    expect(checkById(report, "exclusions-absent").detail).toContain("omo_browser_bridge_search")
    expect(report.ok).toBe(false)
  })
})

describe("lifecycle setupPlan and updatePlan", () => {
  it("#given all sources selected #when setupPlan runs #then stages are ordered and none skip", () => {
    const plan = setupPlan({ sources: { accounts: true, models: true, skills: true, mcp: true } })
    expect(plan.stages.map((s) => s.id)).toEqual(["detect", "credentials", "assets", "providers", "model-choices"])
    expect(plan.stages.every((s) => !s.skip)).toBe(true)
  })

  it("#given no sources selected #when setupPlan runs #then detect runs, others skip, OAuth never imported", () => {
    const plan = setupPlan({ sources: { accounts: false, models: false, skills: false, mcp: false } })
    expect(plan.stages.map((s) => s.id)).toEqual(["detect", "credentials", "assets", "providers", "model-choices"])
    expect(plan.stages.find((s) => s.id === "detect")?.skip).toBe(false)
    expect(plan.stages.filter((s) => s.id !== "detect").every((s) => s.skip)).toBe(true)
    expect(plan.notes.join("\n")).toContain("OAuth")
    expect(plan.notes.join("\n")).toContain("never imported")
  })

  it("#given equal or newer versions #when updatePlan runs #then current vs update-available", () => {
    expect(updatePlan("1.2.3", "1.2.3").action).toBe("current")
    expect(updatePlan("1.2.3", "v1.2.3").action).toBe("current")
    const available = updatePlan("1.2.3", "1.3.0")
    expect(available.action).toBe("update-available")
    expect(available.print).toContain("1.3.0")
    expect(updatePlan("1.2.3", null).action).toBe("unknown")
  })
})

describe("lifecycle feature factory", () => {
  it("#given doctor deps in services #when doctor tool runs #then it reports the service-backed failure", async () => {
    const feature = createLifecycleFeature()
    expect(feature.name).toBe("lifecycle")
    expect(feature.claims?.tools).toEqual(["doctor", "setup_plan", "update_status"])
    const services = new Map<string, unknown>([["lifecycle", { ...passingDeps, configValid: false }]])
    const registration = await feature.init(makeContext(services))
    expect(Object.keys(registration.tools ?? {}).sort()).toEqual(["doctor", "setup_plan", "update_status"])
    const report = (await toolExecute(registration.tools, "doctor")({}, { sessionID: "s1" })) as DoctorReport
    expect(checkById(report, "config-valid").status).toBe("fail")
    expect(report.ok).toBe(false)
  })
})

describe("lifecycle companion CLI", () => {
  it("#given sync without a TTY #when runCli runs sync #then it refuses phrase ceremonies", () => {
    for (const sub of ["enable", "approve", "recover", "ownership", "status"]) {
      const result = runCli(["sync", sub], { isTTY: false })
      expect(result.code).toBe(1)
      expect(result.lines.join("\n")).toContain("TTY required; phrase ceremonies never run in tools")
    }
  })

  it("#given doctor deps injected #when runCli runs doctor #then exit 0 on pass, 1 on fail", () => {
    const passing = runCli(["doctor"], { doctorDeps: passingDeps })
    expect(passing.code).toBe(0)
    expect(passing.lines.join("\n")).toContain("config-valid: pass")
    const failing = runCli(["doctor"], { doctorDeps: { ...passingDeps, engineAvailable: false } })
    expect(failing.code).toBe(1)
    expect(failing.lines.join("\n")).toContain("engine-probe: fail")
  })

  it("#given doctor deps injected #when runCli runs doctor --json #then output parses as report", () => {
    const result = runCli(["doctor", "--json"], { doctorDeps: passingDeps })
    const parsed = JSON.parse(result.lines.join("\n")) as DoctorReport
    expect(result.code).toBe(0)
    expect(parsed.ok).toBe(true)
    expect(parsed.checks).toHaveLength(5)
  })

  it("#given no TTY #when runCli runs setup --dry-run #then plan prints; without dry-run it refuses", () => {
    const dry = runCli(["setup", "--dry-run"], { isTTY: false })
    expect(dry.code).toBe(0)
    expect(dry.lines.join("\n")).toContain("detect: run")
    const live = runCli(["setup"], { isTTY: false })
    expect(live.code).toBe(1)
    expect(live.lines.join("\n")).toContain("TTY required")
  })

  it("#given a newer latest version #when runCli runs update --apply #then print-only with cache note", () => {
    const result = runCli(["update", "--apply"], { currentVersion: "1.0.0", latestVersion: "1.1.0" })
    expect(result.code).toBe(0)
    expect(result.lines.join("\n")).toContain("print-only")
    expect(result.lines.join("\n")).toContain("cache note")
  })

  it("#given account/thread commands #when runCli runs them #then stubs print", () => {
    const account = runCli(["account", "status"], {})
    expect(account.lines.join("\n")).toContain("signed-in: false")
    expect(runCli(["thread", "list"], {}).lines).toEqual(["upstream sessions via opencode session list"])
  })
})

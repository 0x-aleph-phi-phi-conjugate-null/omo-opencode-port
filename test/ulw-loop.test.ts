import { describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createUlwLoopFeature } from "../src/features/ulw-loop.ts"
import type { HostClient } from "../src/kernel/host-types.ts"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"

type Tool = { description: string; execute(args: Record<string, unknown>, ctx?: { sessionID: string }): Promise<unknown> }
function fakeCtx(projectDir: string): FeatureContext {
  const client: HostClient = {
    session: { prompt: async () => null, promptAsync: async () => null, messages: async () => null, abort: async () => null },
  }
  const data = new Map<string, unknown>()
  return {
    log: () => undefined,
    location: { directory: projectDir, worktree: projectDir },
    options: {},
    config: {},
    client,
    storage: {
      get: async (key: string) => data.get(key),
      set: async (key: string, value: unknown) => { data.set(key, value) },
      delete: async (key: string) => { data.delete(key) },
    },
    paths: { agentDir: join(projectDir, "agent"), dataDir: join(projectDir, "data"), projectDir },
    injector: { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false },
    services: new Map<string, unknown>(),
    deferStartupWork: () => undefined,
  }
}
async function setup(): Promise<{ tool: Tool; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "ulw-loop-test-"))
  const reg = await createUlwLoopFeature().init(fakeCtx(dir))
  return { tool: reg.tools?.["ulw_loop"] as Tool, dir }
}
function asRec(v: unknown): Record<string, unknown> { return v as Record<string, unknown> }
function checkpointsOf(out: Record<string, unknown>): Array<Record<string, unknown>> {
  return out["checkpoints"] as Array<Record<string, unknown>>
}

describe("createUlwLoopFeature", () => {
  test("#then it provides ulw-loop and claims the ulw_loop tool", () => {
    const feature = createUlwLoopFeature()
    expect(feature.name).toBe("ulw-loop")
    expect(feature.provides).toEqual(["ulw-loop"])
    expect(feature.claims).toEqual({ tools: ["ulw_loop"] })
  })

  describe("#given a fresh tmp project", () => {
    describe("#when start, checkpoint, steer, status and complete run for one session", () => {
      test("#then state round-trips through .omo/ulw-loop/<session>/checkpoint.json", async () => {
        const { tool, dir } = await setup()
        try {
          const call = async (args: Record<string, unknown>): Promise<Record<string, unknown>> =>
            asRec(await tool.execute(args, { sessionID: "ses-1" }))
          const started = await call({ action: "start", objective: "ship the port" })
          expect(started["objective"]).toBe("ship the port")
          expect(started["status"]).toBe("in_progress")
          expect(checkpointsOf(started)).toEqual([])
          const file = join(dir, ".omo", "ulw-loop", "ses-1", "checkpoint.json")
          const onDisk0 = asRec(JSON.parse(await readFile(file, "utf8")) as unknown)
          expect(onDisk0["status"]).toBe("in_progress")
          const checked = await call({ action: "checkpoint", note: "tests green", evidence: "bun test" })
          expect(checkpointsOf(checked)).toHaveLength(1)
          expect(checkpointsOf(checked)[0]).toMatchObject({ note: "tests green", evidence: "bun test" })
          expect(typeof checkpointsOf(checked)[0]?.["ts"]).toBe("string")
          const steered = await call({ action: "steer", note: "prefer the small change" })
          expect(checkpointsOf(steered)).toHaveLength(2)
          expect(steered["degraded"]).toBe(true)
          expect(steered["status"]).toBe("in_progress")
          const status = await call({ action: "status" })
          expect(status["objective"]).toBe("ship the port")
          expect(checkpointsOf(status)).toHaveLength(2)
          expect(status["degraded"]).toBe(true)
          const completed = await call({ action: "complete" })
          expect(completed["status"]).toBe("complete")
          const onDisk = asRec(JSON.parse(await readFile(file, "utf8")) as unknown)
          expect(onDisk["status"]).toBe("complete")
          expect((onDisk["checkpoints"] as unknown[]).length).toBe(2)
          expect(onDisk["degraded"]).toBe(true)
          expect(typeof onDisk["updatedAt"]).toBe("string")
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      })
    })

    describe("#when complete is called before any checkpoint", () => {
      test("#then it errors naming the checkpoint requirement and the loop stays in progress", async () => {
        const { tool, dir } = await setup()
        try {
          const call = async (args: Record<string, unknown>): Promise<Record<string, unknown>> =>
            asRec(await tool.execute(args, { sessionID: "ses-2" }))
          await call({ action: "start", objective: "no evidence yet" })
          const refused = await call({ action: "complete" })
          expect(String(refused["error"])).toContain("checkpoint")
          const status = await call({ action: "status" })
          expect(status["status"]).toBe("in_progress")
          expect(checkpointsOf(status)).toEqual([])
          const missing = asRec(await tool.execute({ action: "status" }, { sessionID: "ses-unknown" }))
          expect(missing["error"]).toBe("ulw-loop not found")
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      })
    })
  })
})

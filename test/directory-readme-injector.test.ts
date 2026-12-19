// given / when / then
import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createDirectoryReadmeInjectorFeature } from "../src/features/directory-readme-injector.ts"
import type { FeatureContext, Registration } from "../src/kernel/micro-feature.ts"

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function project(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "omo-readme-"))
  roots.push(root)
  await writeFile(join(root, "README.md"), "# root readme\n")
  await mkdir(join(root, "sub", "deep"), { recursive: true })
  await writeFile(join(root, "sub", "README.md"), "# sub readme\n")
  await writeFile(join(root, "sub", "deep", "file.ts"), "export {}\n")
  return root
}

function makeCtx(projectDir: string): FeatureContext {
  const store = new Map<string, unknown>()
  return {
    log: () => {},
    location: { directory: projectDir, worktree: projectDir },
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
    paths: { agentDir: "/tmp/agent", dataDir: "/tmp/data", projectDir },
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

async function readOnce(
  reg: Registration,
  sessionID: string,
  title: string,
): Promise<Record<string, unknown>> {
  const output: Record<string, unknown> = { title, output: "file body" }
  await hookOf(reg, "tool.after")({ tool: "read", sessionID } as never, output as never)
  return output
}

describe("directory-readme-injector", () => {
  test("#given nested read #when tool.after runs #then root+sub READMEs injected root-first once", async () => {
    const root = await project()
    const reg = await createDirectoryReadmeInjectorFeature().init(makeCtx(root))
    const out = await readOnce(reg, "s1", join(root, "sub", "deep", "file.ts"))
    const text = String(out["output"])
    expect(text).toContain("# root readme")
    expect(text).toContain("# sub readme")
    expect(text.indexOf("# root readme")).toBeLessThan(text.indexOf("# sub readme"))

    const again = await readOnce(reg, "s1", join(root, "sub", "deep", "file.ts"))
    expect(String(again["output"])).toBe("file body")
  })

  test("#given parallel reads #when both run #then each README injected exactly once", async () => {
    const root = await project()
    const reg = await createDirectoryReadmeInjectorFeature().init(makeCtx(root))
    const [a, b] = await Promise.all([
      readOnce(reg, "s1", join(root, "sub", "deep", "file.ts")),
      readOnce(reg, "s1", join(root, "sub", "deep", "file.ts")),
    ])
    const combined = `${String(a["output"])}\n${String(b["output"])}`
    expect(combined.split("# sub readme").length - 1).toBe(1)
    expect(combined.split("# root readme").length - 1).toBe(1)
  })

  test("#given non-read tool #when tool.after runs #then output untouched", async () => {
    const root = await project()
    const reg = await createDirectoryReadmeInjectorFeature().init(makeCtx(root))
    const output: Record<string, unknown> = { title: join(root, "sub", "deep", "file.ts"), output: "x" }
    await hookOf(reg, "tool.after")({ tool: "edit", sessionID: "s1" } as never, output as never)
    expect(String(output["output"])).toBe("x")
  })

  test("#given V2-shaped args path without title #when tool.after runs #then README injected from args", async () => {
    const root = await project()
    const reg = await createDirectoryReadmeInjectorFeature().init(makeCtx(root))
    const output: Record<string, unknown> = { output: "file body" }
    await hookOf(reg, "tool.after")(
      { tool: "read", sessionID: "s1", args: { path: "sub/deep/file.ts" } } as never,
      output as never,
    )
    expect(String(output["output"])).toContain("# sub readme")
  })

  test("#given V2 object-shaped output #when injected #then first text part carries original plus README", async () => {
    const root = await project()
    const reg = await createDirectoryReadmeInjectorFeature().init(makeCtx(root))
    const output: Record<string, unknown> = {
      output: { content: [{ type: "text", text: "file body" }] },
    }
    await hookOf(reg, "tool.after")(
      { tool: "read", sessionID: "s1", args: { path: join(root, "sub", "deep", "file.ts") } } as never,
      output as never,
    )
    const parts = (output["output"] as { content: Array<{ text: string }> }).content
    expect(parts[0]!.text).toContain("file body")
    expect(parts[0]!.text).toContain("# sub readme")
  })

  test("#given oversized README #when injected #then capped with truncation notice", async () => {
    const root = await project()
    await writeFile(join(root, "README.md"), "y".repeat(9000))
    const reg = await createDirectoryReadmeInjectorFeature().init(makeCtx(root))
    const out = await readOnce(reg, "s1", join(root, "sub", "deep", "file.ts"))
    const text = String(out["output"])
    expect(text).toContain("Content was truncated")
    expect(text.length).toBeLessThan(9000)
  })
})

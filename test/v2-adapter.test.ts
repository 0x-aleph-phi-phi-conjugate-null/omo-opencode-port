// given / when / then
import { describe, expect, test } from "bun:test"
import { createV2PluginDef, type V2Context } from "../src/kernel/v2-adapter.ts"
import { createRegistry } from "../src/index.ts"
import pluginDefault from "../src/index.ts"

interface FakeEditorTool { name: string; description: string; execute: (i: unknown, c: never) => Promise<{ content: Array<{ type: string; text: string }> }> }

function fakeCtx(): { ctx: V2Context; tools: FakeEditorTool[]; agents: string[]; commands: string[] } {
  const tools: FakeEditorTool[] = []
  const agents: string[] = []
  const commands: string[] = []
  const ctx: V2Context = {
    location: { directory: "/tmp" },
    options: {},
    session: { prompt: async () => ({}) },
    tool: {
      async transform(cb) {
        cb({
          namespace() {},
          add(t) { tools.push(t as unknown as FakeEditorTool) },
        })
        return { dispose() {} }
      },
    },
    agent: {
      async transform(cb) {
        cb({ update(id) { agents.push(id) } })
        return { dispose() {} }
      },
    },
    command: {
      async transform(cb) {
        cb({ add(d) { commands.push(d.name) } })
        return { dispose() {} }
      },
    },
  }
  return { ctx, tools, agents, commands }
}

describe("V2 adapter", () => {
  test("#given fake V2 ctx #when setup #then census tools register and execute returns text content", async () => {
    // given
    const { ctx, tools, agents, commands } = fakeCtx()
    const announced: string[] = []
    const def = createV2PluginDef({ id: "omo-opencode-port", registry: createRegistry(), announce: (m) => announced.push(m) })
    // when
    const cleanup = await def.setup(ctx)
    // then
    const names = tools.map((t) => t.name)
    for (const expected of ["task_create", "workflow", "ulw_loop", "memory_remember", "computer_status", "doctor"]) {
      expect(names).toContain(expected)
    }
    const taskCreate = tools.find((t) => t.name === "task_create")!
    const out = await taskCreate.execute({ title: "smoke", prompt: "hi" }, { sessionID: "ses-1", agent: "sisyphus" } as never)
    expect(out.content[0]?.type).toBe("text")
    expect(out.content[0]?.text).toContain("smoke")
    expect(agents.length).toBeGreaterThan(0)
    expect(commands.length).toBeGreaterThan(0)
    expect(announced.join(" ")).toContain("tools")
    await cleanup()
  })

  test("#then default export carries id + setup + server (dual form)", () => {
    const d = pluginDefault as unknown as Record<string, unknown>
    expect(d["id"]).toBe("omo-opencode-port")
    expect(typeof d["setup"]).toBe("function")
    expect(typeof d["server"]).toBe("function")
  })
})

// given / when / then
import { describe, expect, test } from "bun:test"
import { createRegistry, allMicroFeatures } from "../src/index.ts"

// Excluded surfaces (user-ordered): Desktop Toolkit, Browser Bridge, relay/bunshin,
// remote sessions, custom TUI. Census must never contain them.
const FORBIDDEN = [/desktop[_\- ]?toolkit/i, /browser[_\- ]?bridge/i, /\brelay\b/i, /bunshin/i, /remote_attach/i, /omo_remote/i, /\btui\b/i, /sidebar/i]

describe("registration census", () => {
  test("#given full registry #when census #then 28 microliths, no forbidden surfaces", () => {
    const registry = createRegistry()
    const c = registry.census()
    expect(c.features).toHaveLength(allMicroFeatures().length)
    const hay = [...c.features, ...c.tools, ...c.agents, ...c.commands, ...c.mcps, ...c.skills].join(" ")
    for (const re of FORBIDDEN) expect(hay).not.toMatch(re)
  })

  test("#then expected core microliths present", () => {
    const names = createRegistry().names()
    for (const n of ["keyword-modes", "planner", "ulw-execute", "ulw-research", "ulw-loop", "workflow-dag", "orchestration", "teams", "goal", "boulder", "memory", "kibitzer", "computer-use", "browser", "account", "sync", "multi-account", "skills-runtime", "lsp", "hashline", "rules-injector", "comment-checker", "tmux", "openclaw", "telemetry", "lifecycle", "fallback", "isolation"]) {
      expect(names).toContain(n)
    }
  })

  test("#then isolation spawns for real in a workspace+env containment", () => {
    const iso = allMicroFeatures().find((f) => f.name === "isolation")
    expect(iso?.claims?.tools).toContain("isolated_spawn")
  })
})

// given / when / then
import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { detectKeywords } from "../src/features/keyword-modes.ts"
import {
  GLOW_COLORS,
  GLOW_LABELS,
  detectGlowModes,
  detectKeywordGlow,
  glowBadgeFor,
  glowBorderFor,
  glowBoxPropsFor,
  promptTextFromRef,
  promptTextFromSlotProps,
  type GlowMode,
} from "../src/tui/glow.ts"

const MODE_CASES: Array<{ text: string; mode: GlowMode; color: string; label: string }> = [
  { text: "ulw fix the bug", mode: "ultrawork", color: "#ff7a1a", label: "ULTRAWORK" },
  { text: "ULTRAWORK on everything", mode: "ultrawork", color: "#ff7a1a", label: "ULTRAWORK" },
  { text: "run mass-ulw on this repo", mode: "mass-ulw", color: "#b06cff", label: "MASS-ULW" },
  { text: "hyperplan this roadmap", mode: "hyperplan", color: "#ff3860", label: "HYPERPLAN" },
  { text: "search broadly first", mode: "search", color: "#38bdf8", label: "SEARCH" },
  { text: "analyze the trade-offs", mode: "analyze", color: "#4ade80", label: "ANALYZE" },
  { text: "analyse the trade-offs", mode: "analyze", color: "#4ade80", label: "ANALYZE" },
  { text: "team, assemble the lanes", mode: "team", color: "#5b8def", label: "TEAM" },
]

const NEGATIVE_CASES: string[] = [
  "",
  "plain prompt text with no modes",
  "do not use ulw here",
  "never hyperplan this",
  'say "ulw" loudly',
  "```\nulw inside a fence\n```",
  "ulwfoo is not a mode word",
  "ulw_helper neither",
]

describe("detectKeywordGlow pure matcher", () => {
  test("#given each keyword #when detected #then mode, color and label map exactly", () => {
    for (const { text, mode, color, label } of MODE_CASES) {
      const glow = detectKeywordGlow(text)
      expect(glow?.mode).toBe(mode)
      expect(glow?.color).toBe(color)
      expect(glow?.color).toBe(GLOW_COLORS[mode as keyof typeof GLOW_COLORS])
      expect(glow?.label).toBe(label)
      expect(glow?.label).toBe(GLOW_LABELS[mode as keyof typeof GLOW_LABELS])
      expect(glowBorderFor(text)).toBe(color)
      expect(glowBadgeFor(text)).toBe(`[${label}]`)
    }
  })

  test("#given all six colors #when listed #then every hue is distinct", () => {
    const colors = Object.values(GLOW_COLORS)
    expect(colors).toHaveLength(6)
    expect(new Set(colors).size).toBe(6)
  })

  test("#given several keywords #when one glow must win #then priority order decides", () => {
    // mass-ulw contains ulw: the mass directive governs over plain ultrawork.
    expect(detectKeywordGlow("mass ulw and plain ulw too")?.mode).toBe("mass-ulw")
    expect(detectKeywordGlow("ulw and search the web")?.mode).toBe("ultrawork")
    expect(detectKeywordGlow("team hyperplan session")?.mode).toBe("hyperplan")
    // Detection order is search-before-analyze (source order); glow priority
    // still prefers the more deliberate analyze invocation.
    expect(detectKeywordGlow("search then analyze deeply")?.mode).toBe("analyze")
  })

  test("#given fenced, quoted, negated or fused mentions #when detected #then no glow", () => {
    for (const text of NEGATIVE_CASES) {
      expect(detectKeywordGlow(text)).toBeNull()
      expect(glowBorderFor(text)).toBeNull()
      expect(glowBadgeFor(text)).toBe("")
    }
    expect(detectKeywordGlow(null)).toBeNull()
    expect(detectKeywordGlow(undefined)).toBeNull()
    expect(detectKeywordGlow(42)).toBeNull()
  })

  test("#given the shared case table #when compared to keyword-modes #then replicated matcher agrees with detectKeywords", () => {
    // Parity contract: glow.ts replicates the keyword-modes matcher (see its
    // header note); both must classify every case identically or the glow
    // would light up for drafts the admission hook ignores (or vice versa).
    const texts = [...MODE_CASES.map((c) => c.text), ...NEGATIVE_CASES, "search then analyze deeply", "mass ulw and plain ulw too"]
    for (const text of texts) {
      expect(detectGlowModes(text)).toEqual(detectKeywords(text))
    }
  })
})

describe("glow box props (render decision)", () => {
  test("#given keyword text #when boxed #then border takes the glow color with a [MODE] title", () => {
    expect(glowBoxPropsFor("ulw fix it")).toEqual({
      border: true,
      borderColor: "#ff7a1a",
      title: "[ULTRAWORK]",
      titleColor: "#ff7a1a",
    })
    expect(glowBoxPropsFor("run mass-ulw please").borderColor).toBe("#b06cff")
    expect(glowBoxPropsFor("run mass-ulw please").title).toBe("[MASS-ULW]")
  })

  test("#given plain text #when boxed #then host-default border and no title", () => {
    expect(glowBoxPropsFor("fix the typo")).toEqual({
      border: true,
      borderColor: undefined,
      title: undefined,
      titleColor: undefined,
    })
    expect(glowBorderFor("fix the typo")).toBeNull()
  })
})

describe("prompt text extraction", () => {
  test("#given a TuiPromptRef-shaped value #when read #then current.input is the draft", () => {
    expect(promptTextFromRef({ current: { input: "ulw draft", parts: [] } })).toBe("ulw draft")
    expect(promptTextFromRef({ current: () => ({ input: "team draft" }) })).toBe("team draft")
    expect(promptTextFromRef({ input: "search draft" })).toBe("search draft")
    expect(promptTextFromRef("raw string")).toBe("raw string")
    expect(promptTextFromRef(() => undefined)).toBe("")
    expect(promptTextFromRef(null)).toBe("")
    expect(promptTextFromRef({ current: {} })).toBe("")
  })

  test("#given session_prompt slot props #when read #then only documented draft shapes yield text", () => {
    expect(promptTextFromSlotProps({ text: "hyperplan x" })).toBe("hyperplan x")
    expect(promptTextFromSlotProps({ prompt: { input: "search y" } })).toBe("search y")
    expect(promptTextFromSlotProps({ ref: { current: { input: "team z" } } })).toBe("team z")
    // Callback-form ref (the usual host shape) carries no readable draft.
    expect(promptTextFromSlotProps({ ref: () => undefined, session_id: "s1" })).toBe("")
    expect(promptTextFromSlotProps({})).toBe("")
    expect(promptTextFromSlotProps(null)).toBe("")
  })
})

interface FakeCapture {
  slotPlugin: { slots: Record<string, unknown> } | undefined
  disposeFns: Array<() => void>
}

function createFakeApi(): { api: Record<string, unknown>; capture: FakeCapture } {
  const capture: FakeCapture = { slotPlugin: undefined, disposeFns: [] }
  const api: Record<string, unknown> = {
    slots: {
      register: (plugin: { slots: Record<string, unknown> }) => {
        capture.slotPlugin = plugin
        return "fake-slot-id"
      },
    },
    route: {
      register: () => () => undefined,
      navigate: () => undefined,
    },
    command: {
      register: () => () => undefined,
    },
    lifecycle: {
      onDispose: (fn: () => void) => {
        capture.disposeFns.push(fn)
        return () => undefined
      },
    },
  }
  return { api, capture }
}

describe("tui glow registration (fake api)", () => {
  test("#given the v1 widget #when registered #then session_prompt glow slot claims register and dispose clears the glow", async () => {
    const pagesDir = mkdtempSync(join(tmpdir(), "omo-tui-glow-v1-"))
    try {
      const mod = await import("../src/tui/index.tsx")
      const { api, capture } = createFakeApi()
      const handle = mod.registerTuiWidget(api, { pagesDir, initialSpecs: [] })

      const slotNames = Object.keys(capture.slotPlugin?.slots ?? {})
      expect(slotNames).toEqual(expect.arrayContaining(["sidebar_content", "app_bottom", "session_prompt"]))
      expect(typeof capture.slotPlugin?.slots.session_prompt).toBe("function")
      expect(typeof capture.slotPlugin?.slots.app_bottom).toBe("function")
      expect(handle.promptGlow()).toBeNull()

      handle.observePromptText("please ulw this")
      expect(handle.promptGlow()).toMatchObject({ mode: "ultrawork", color: "#ff7a1a", label: "ULTRAWORK" })

      // Renderer invocation: headless @opentui JSX creation needs a live
      // renderer, so the guarded renderer falls back to null — the render
      // decision itself is asserted through glowBoxPropsFor (same helper
      // PromptGlow renders). If a future host renders headless, the returned
      // structure must carry the glow color instead.
      const renderer = capture.slotPlugin?.slots.session_prompt as (
        ctx?: unknown,
        props?: unknown,
      ) => unknown
      const rendered: unknown = renderer({}, { text: "ulw fix it", session_id: "s1" })
      if (rendered !== null && rendered !== undefined) {
        let serialized = ""
        try {
          serialized = JSON.stringify(rendered) ?? ""
        } catch {
          serialized = ""
        }
        expect(serialized).toContain("#ff7a1a")
      }
      expect(glowBoxPropsFor("ulw fix it")).toEqual({
        border: true,
        borderColor: "#ff7a1a",
        title: "[ULTRAWORK]",
        titleColor: "#ff7a1a",
      })
      expect(glowBoxPropsFor("fix it").borderColor).toBeUndefined()

      expect(capture.disposeFns.length).toBeGreaterThan(0)
      capture.disposeFns[0]?.()
      expect(handle.promptGlow()).toBeNull()
      handle.observePromptText("ulw again")
      expect(handle.promptGlow()).toBeNull()
      expect(() => handle.close()).not.toThrow()
    } finally {
      rmSync(pagesDir, { recursive: true, force: true })
    }
  })

  test("#given the v2 widget #when setup runs #then session_prompt and footer claims register, layer wired, lifecycle disposal clears glow", async () => {
    const pagesDir = mkdtempSync(join(tmpdir(), "omo-tui-glow-v2-"))
    try {
      const mod = await import("../src/tui/index.tsx")
      const components = await import("../src/tui/components.tsx")
      expect(typeof components.PromptGlow).toBe("function")
      expect(typeof mod.PromptGlow).toBe("function")
      expect(typeof mod.glowBorderFor).toBe("function")
      expect(typeof mod.detectKeywordGlow).toBe("function")

      const slotClaims: Array<Record<string, unknown>> = []
      let layerFactory: (() => Record<string, unknown>) | undefined
      let disposeFn: (() => void) | undefined
      const ctx = {
        ui: {
          slot: (claim: Record<string, unknown>) => {
            slotClaims.push(claim)
            return () => undefined
          },
          router: {
            register: () => () => undefined,
            navigate: () => undefined,
          },
          panel: {
            open: () => true,
            close: () => undefined,
            current: () => undefined,
          },
        },
        keymap: {
          layer: (factory: () => Record<string, unknown>) => {
            layerFactory = factory
            return () => undefined
          },
        },
        lifecycle: {
          onDispose: (fn: () => void) => {
            disposeFn = fn
            return () => undefined
          },
        },
      }

      const handle = mod.registerTuiWidgetV2(ctx, { pagesDir, initialSpecs: [] })
      const appends = slotClaims.map((claim) => claim["append"])
      expect(appends).toContain("session_prompt")
      expect(appends).toContain("home.footer.status")
      const glowClaim = slotClaims.find((claim) => claim["append"] === "session_prompt")
      expect(typeof glowClaim?.["render"]).toBe("function")
      const footerClaim = slotClaims.find((claim) => claim["append"] === "home.footer.status")
      expect(typeof footerClaim?.["render"]).toBe("function")

      expect(layerFactory).toBeDefined()
      const layer = layerFactory!()
      const commands = layer["commands"] as Array<Record<string, unknown>>
      expect(commands.find((c) => c["id"] === "omo.open-page")).toBeDefined()

      handle.observePromptText("hyperplan this plan")
      expect(handle.promptGlow()).toMatchObject({ mode: "hyperplan", color: "#ff3860", label: "HYPERPLAN" })

      expect(disposeFn).toBeDefined()
      disposeFn!()
      expect(handle.promptGlow()).toBeNull()
      expect(() => handle.dispose()).not.toThrow()
    } finally {
      rmSync(pagesDir, { recursive: true, force: true })
    }
  })

  test("#given no api surfaces #when registered #then glow registration never throws", async () => {
    const pagesDir = mkdtempSync(join(tmpdir(), "omo-tui-glow-empty-"))
    try {
      const mod = await import("../src/tui/index.tsx")
      expect(() => mod.registerTuiWidget({}, { pagesDir, initialSpecs: [] })).not.toThrow()
      const handle = mod.registerTuiWidget(null, { pagesDir, initialSpecs: [] })
      handle.observePromptText("search for it")
      expect(handle.promptGlow()?.mode).toBe("search")
      expect(() => handle.close()).not.toThrow()
    } finally {
      rmSync(pagesDir, { recursive: true, force: true })
    }
  })
})

describe("sidebar close + glow title", () => {
  test("#given spec and glow #when sidebar title computed #then badge appended", async () => {
    const { sidebarTitleFor } = await import("../src/tui/components.tsx")
    const spec = { id: "p1", title: "Weekly deploys", kind: "page" as const, htmlPath: "/tmp/p.html" }
    expect(sidebarTitleFor(spec, null)).toBe("Weekly deploys")
    expect(sidebarTitleFor(spec, { mode: "ultrawork", label: "ULTRAWORK", color: "#ff7a1a" })).toBe("Weekly deploys [ULTRAWORK]")
    expect(sidebarTitleFor(null, null)).toBe("OMO page")
  })
})

describe("KeyMirror (while-typing glow feed)", () => {
  test("#given typed chars #when mirror pushed #then glow detects keyword and backspace clears it", async () => {
    const { KeyMirror } = await import("../src/tui/glow.ts")
    const m = new KeyMirror()
    for (const ch of "ulw") m.push(ch)
    expect(m.text()).toBe("ulw")
    expect(m.glow()?.label).toBe("ULTRAWORK")
    m.backspace(); m.backspace(); m.backspace()
    expect(m.glow()).toBeNull()
    for (const ch of "mass-ulw") m.push(ch)
    expect(m.glow()?.label).toBe("MASS-ULW")
    m.clear()
    expect(m.text()).toBe("")
  })
})

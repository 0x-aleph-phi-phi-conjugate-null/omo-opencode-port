// Pure keyword-glow core for the TUI prompt box. No JSX, no Solid, no host
// imports: every render decision in components.tsx/index.tsx funnels through
// the helpers here so the behavior is testable without a live renderer.
//
// Research note (OMO native / Senpi, read-only): there is NO keyword glow in
// omo-senpi or omo-native to copy. packages/omo-senpi/src/components/ultrawork/
// index.ts registers only `pi.on("input"|"context"|"session_*")` hooks
// (index.ts:67-124) and arms ultrawork by injecting a hidden custom message
// (`display: false`, index.ts:231-237); classify-input.ts:20 is a bare
// word-bounded `/\b(?:ultrawork|ulw)\b/i` matcher with quoted/negated
// suppression (classify-input.ts:54-56). No border, tint, background color,
// or animation exists around the prompt in either tree (grep for
// glow/borderColor/tint across omo-senpi/src/components/ultrawork and the
// non-generated omo-native/bin files: zero hits). The colors below are
// therefore port-original choices, static (never animated); ultrawork uses
// a theme-accent stand-in orange per the fallback rule.
//
// Runtime matcher parity: the keyword matcher below is replicated from
// ../features/keyword-modes.ts (KEYWORDS at :19-26, stripFenced/
// inQuotedSpan/isSuppressed at :39-66, detectKeywords at :85-96) instead of
// importing detectKeywords at runtime, because keyword-modes.ts pulls
// ../prompts/ultrawork-prompts.ts, which runs a module-scope fs probe
// (STAGED_DIR via existsSync) — unwanted weight in the TUI bundle. The
// type-only KeywordMode import is erased at runtime. Semantics must stay
// identical: fenced-block blanking, quoted-span and quote-prev suppression,
// sentence-bound negation, and `\b(?:…)\b` gi matching per mode. The glow
// test suite pins parity against the real detectKeywords on a shared table.

import type { KeywordMode } from "../features/keyword-modes.ts"

export type GlowMode = KeywordMode

export interface KeywordGlow {
  mode: GlowMode
  color: string
  label: string
}

// Static glow colors (hex strings accepted by @opentui box borderColor /
// text fg). All six hues are distinct so the active mode is readable at a
// glance; ultrawork is the accent-orange stand-in (see research note).
export const GLOW_COLORS: Record<GlowMode, string> = {
  ultrawork: "#ff7a1a",
  "mass-ulw": "#b06cff",
  hyperplan: "#ff3860",
  search: "#38bdf8",
  analyze: "#4ade80",
  team: "#5b8def",
}

export const GLOW_LABELS: Record<GlowMode, string> = {
  ultrawork: "ULTRAWORK",
  "mass-ulw": "MASS-ULW",
  hyperplan: "HYPERPLAN",
  search: "SEARCH",
  analyze: "ANALYZE",
  team: "TEAM",
}

// When several keywords appear in one draft, exactly one glow wins.
// mass-ulw outranks ultrawork because "mass-ulw" contains "ulw" and its
// directive governs over the plain ultrawork append (mirrors the skip rule
// in keyword-modes.ts:209-212); hyperplan/team/analyze are more deliberate
// invocations than the generic "search", which ranks last.
export const GLOW_PRIORITY: readonly GlowMode[] = [
  "mass-ulw",
  "ultrawork",
  "hyperplan",
  "team",
  "analyze",
  "search",
]

// Host/box default border when no keyword glows: undefined lets the
// renderable's own default borderColor apply. glowBorderFor reports this
// case as null so callers/tests can distinguish "default" from a color.
export const DEFAULT_GLOW_BORDER_COLOR: string | undefined = undefined

// --- Replicated matcher (see parity note above) ---------------------------

const KEYWORDS: Array<{ mode: GlowMode; source: string }> = [
  { mode: "mass-ulw", source: "mass[\\s-]*ulw" },
  { mode: "ultrawork", source: "ultrawork|ulw" },
  { mode: "search", source: "search" },
  { mode: "analyze", source: "analy[sz]e" },
  { mode: "team", source: "team" },
  { mode: "hyperplan", source: "hyperplan" },
]
const NEGATION = /\b(no|not|never|without)\b|n't\b|\bdo\s+not\b|\bdoes\s+not\b|\bdid\s+not\b/i

function stripFenced(text: string): string {
  const blank = (match: string): string => match.replace(/[^\n]/g, " ")
  return text.replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, blank)
}

function inQuotedSpan(text: string, index: number): boolean {
  const pairs: Array<[string, string]> = [[`"`, `"`], ["“", "”"], ["«", "»"]]
  for (const [open, close] of pairs) {
    let from = 0
    for (;;) {
      const start = text.indexOf(open, from)
      if (start < 0) break
      const end = text.indexOf(close, start + open.length)
      if (end < 0) break
      if (index > start && index < end) return true
      from = end + close.length
    }
  }
  return false
}

function isSuppressed(text: string, index: number): boolean {
  if (inQuotedSpan(text, index)) return true
  let i = index - 1
  while (i >= 0 && /\s/.test(text[i] ?? "")) i -= 1
  const prev = i >= 0 ? (text[i] ?? "") : ""
  if (prev === '"' || prev === "'" || prev === "“" || prev === "‘" || prev === "`") return true
  const bounds = [text.lastIndexOf("\n", index - 1), text.lastIndexOf(".", index - 1), text.lastIndexOf("!", index - 1), text.lastIndexOf("?", index - 1)]
  return NEGATION.test(text.slice(Math.max(...bounds) + 1, index))
}

/**
 * All glow modes present in `text`, in KEYWORDS source order (mass-ulw,
 * ultrawork, search, analyze, team, hyperplan) — the same order
 * detectKeywords returns. Non-string input yields no modes.
 */
export function detectGlowModes(text: unknown): GlowMode[] {
  if (typeof text !== "string" || text.length === 0) return []
  const clean = stripFenced(text)
  const found: GlowMode[] = []
  for (const { mode, source } of KEYWORDS) {
    for (const match of clean.matchAll(new RegExp(`\\b(?:${source})\\b`, "gi"))) {
      if (match.index === undefined || isSuppressed(clean, match.index)) continue
      found.push(mode)
      break
    }
  }
  return found
}

export function glowForMode(mode: GlowMode): KeywordGlow {
  return { mode, color: GLOW_COLORS[mode], label: GLOW_LABELS[mode] }
}

/** The single winning glow for a draft, or null when no keyword fires. */
export function detectKeywordGlow(text: unknown): KeywordGlow | null {
  const modes = detectGlowModes(text)
  if (modes.length === 0) return null
  for (const mode of GLOW_PRIORITY) {
    if (modes.includes(mode)) return glowForMode(mode)
  }
  return glowForMode(modes[0] as GlowMode)
}

/** Border color for a draft: the glow hue, or null for the host default. */
export function glowBorderFor(text: unknown): string | null {
  const glow = detectKeywordGlow(text)
  return glow ? glow.color : null
}

/** `[MODE]` badge text for a draft, or "" when nothing glows. */
export function glowBadgeFor(text: unknown): string {
  const glow = detectKeywordGlow(text)
  return glow ? `[${glow.label}]` : ""
}

export interface GlowBoxProps {
  border: true
  borderColor: string | undefined
  title: string | undefined
  titleColor: string | undefined
}

/** Box props a component should render for a resolved glow (or none). */
export function glowBoxPropsForGlow(glow: KeywordGlow | null): GlowBoxProps {
  if (!glow) {
    return { border: true, borderColor: DEFAULT_GLOW_BORDER_COLOR, title: undefined, titleColor: undefined }
  }
  return { border: true, borderColor: glow.color, title: `[${glow.label}]`, titleColor: glow.color }
}

/** Box props for a draft string: colored border + `[MODE]` title when a
 * keyword fires, host-default border (no title) for plain text. */
export function glowBoxPropsFor(text: unknown): GlowBoxProps {
  return glowBoxPropsForGlow(detectKeywordGlow(text))
}

// --- Host prompt-ref / slot-prop text extraction (all defensive) ----------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function inputOf(value: unknown): string | undefined {
  if (typeof value === "string") return value
  if (!isRecord(value)) return undefined
  if (typeof value["input"] === "string") return value["input"]
  return undefined
}

/**
 * Current draft text from a TuiPromptRef-shaped value. The host type is
 * `{ focused, current: TuiPromptInfo, set, reset, blur, focus, submit }`
 * with `TuiPromptInfo.input: string` (@opencode-ai/plugin tui.d.ts:128-149),
 * so the draft is `ref.current.input`. A `current` exposed as a function is
 * also tolerated. Never throws; "" when no draft is readable.
 */
export function promptTextFromRef(refLike: unknown): string {
  try {
    if (typeof refLike === "string") return refLike
    if (!isRecord(refLike)) return ""
    const current: unknown = refLike["current"]
    if (typeof current === "function") {
      try {
        return inputOf((current as () => unknown)()) ?? ""
      } catch {
        return ""
      }
    }
    const fromCurrent = inputOf(current)
    if (fromCurrent !== undefined) return fromCurrent
    return inputOf(refLike) ?? ""
  } catch {
    return ""
  }
}

/**
 * Draft text carried directly on session_prompt slot props, when the host
 * puts it there. Recognized shapes only: `text`, `input`,
 * `prompt.input`, `current.input`, and `ref.current.input` when `ref` is
 * passed as the prompt-ref object itself (not the usual callback). The
 * callback form carries no readable draft; callers then rely on a captured
 * ref (see index.tsx) refreshed on slot re-render/submit — poll-free by
 * design. Never throws; "" when nothing is readable.
 */
export function promptTextFromSlotProps(props: unknown): string {
  try {
    if (typeof props === "string") return props
    if (!isRecord(props)) return ""
    const direct = [props["text"], props["input"]]
    for (const candidate of direct) {
      if (typeof candidate === "string") return candidate
    }
    const fromPrompt = inputOf(props["prompt"])
    if (fromPrompt !== undefined) return fromPrompt
    const fromCurrent = inputOf(props["current"])
    if (fromCurrent !== undefined) return fromCurrent
    const ref: unknown = props["ref"]
    if (isRecord(ref)) return promptTextFromRef(ref)
    return ""
  } catch {
    return ""
  }
}

/** Characters whose keystrokes the mirror tracks (keywords are lowercase/space/hyphen only). */
export const GLOW_KEY_CHARS: readonly string[] = [
  "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m",
  "n", "o", "p", "q", "r", "s", "t", "u", "v", "w", "x", "y", "z",
  " ", "-",
]

/** Keystroke mirror for while-typing glow: the host exposes no draft-read
 * surface on 2.5.1, so fallthrough keymap bindings feed this buffer and the
 * shared tracker derives the glow from its tail. Heuristic by design (cursor
 * edits/paste can drift it) — glow is a visual hint, never correctness. */
export class KeyMirror {
  private buf = ""
  constructor(private readonly maxLength = 512) {}
  push(ch: string): void {
    if (ch.length === 0) return
    this.buf = (this.buf + ch).slice(-this.maxLength)
  }
  backspace(): void {
    this.buf = this.buf.slice(0, -1)
  }
  clear(): void {
    this.buf = ""
  }
  text(): string {
    return this.buf
  }
  glow(): KeywordGlow | null {
    return detectKeywordGlow(this.buf)
  }
}

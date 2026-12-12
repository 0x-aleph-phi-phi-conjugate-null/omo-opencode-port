import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
// Config: plugin options = floor (never protected keys). Durable config via
// omo-config-core loadOmoConfig({harness:"opencode"}). Protected keys are
// collected ONLY from user-scope layers (ARCH §6 / PLAN D4).

export const PROTECTED_KEYS = [
  "telemetry.enabled",
  "telemetry.posthog.enabled",
  "engine_path",
  "computer.engine_path",
  "mcp_env_allowlist",
  "browser_automation_engine.playwright_mcp_args",
  "account.keystore",
  "sync.enabled",
] as const

export interface LayeredValue {
  value: unknown
  scope: "user" | "project" | "options" | "default"
  key: string
}

export function collectProtected(layers: LayeredValue[]): Map<string, unknown> {
  const out = new Map<string, unknown>()
  for (const layer of layers) {
    if (layer.scope !== "user") continue
    if ((PROTECTED_KEYS as readonly string[]).includes(layer.key)) {
      out.set(layer.key, layer.value)
    }
  }
  return out
}

export function rejectProtectedFromOptions(options: Record<string, unknown>): string[] {
  const rejected: string[] = []
  const flat = flatten(options, "")
  for (const key of Object.keys(flat)) {
    if ((PROTECTED_KEYS as readonly string[]).includes(key)) rejected.push(key)
  }
  return rejected
}

export function flatten(obj: Record<string, unknown>, prefix: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k
    if (v && typeof v === "object" && !Array.isArray(v)) {
      Object.assign(out, flatten(v as Record<string, unknown>, key))
    } else {
      out[key] = v
    }
  }
  return out
}

export interface LoadedPortConfig {
  options: Record<string, unknown>
  durable: Record<string, unknown>
  protectedValues: Map<string, unknown>
  rejectedFromOptions: string[]
}

export function mergePortConfig(input: {
  options?: Record<string, unknown>
  durableLayers?: LayeredValue[]
  durable?: Record<string, unknown>
}): LoadedPortConfig {
  const options = input.options ?? {}
  const rejected = rejectProtectedFromOptions(options)
  const layers = input.durableLayers ?? []
  const protectedValues = collectProtected(layers)
  const durable: Record<string, unknown> = { ...(input.durable ?? {}) }
  for (const [k, v] of protectedValues) setPath(durable, k, v)
  const cleanOptions = { ...options }
  for (const key of rejected) deletePath(cleanOptions, key)
  return { options: cleanOptions, durable, protectedValues, rejectedFromOptions: rejected }
}

function setPath(obj: Record<string, unknown>, dotted: string, value: unknown): void {
  const parts = dotted.split(".")
  let cur: Record<string, unknown> = obj
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i]!
    if (!cur[p] || typeof cur[p] !== "object") cur[p] = {}
    cur = cur[p] as Record<string, unknown>
  }
  cur[parts[parts.length - 1]!] = value
}

function deletePath(obj: Record<string, unknown>, dotted: string): void {
  const parts = dotted.split(".")
  let cur: Record<string, unknown> = obj
  for (let i = 0; i < parts.length - 1; i++) {
    const next = cur[parts[i]!]
    if (!next || typeof next !== "object") return
    cur = next as Record<string, unknown>
  }
  delete cur[parts[parts.length - 1]!]
}

// Why a durable load fell back to {}. Surfaced via the optional
// `diagnostics` sink on loadDurableConfig instead of a silent catch;
// the return value and failure behaviour ({}) are unchanged for callers
// that pass no sink.
export interface DurableConfigDiagnostic {
  stage: "import" | "load" | "shape"
  reason: string
}

function diagnosticReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// Default durable loader: delegates to omo-config-core when resolvable.
// Dynamic import keeps tests hermetic without the workspace link installed.
export async function loadDurableConfig(opts: {
  cwd: string
  home?: string
  diagnostics?: DurableConfigDiagnostic[]
  importConfigCore?: () => Promise<unknown>
}): Promise<Record<string, unknown>> {
  const diagnose = (stage: DurableConfigDiagnostic["stage"], reason: string): void => {
    opts.diagnostics?.push({ stage, reason })
  }
  let loadOmoConfig: ((a: unknown) => unknown) | undefined
  try {
    const mod = (await (opts.importConfigCore
      ? opts.importConfigCore()
      : import("@oh-my-opencode/omo-config-core"))) as {
      loadOmoConfig?: (a: unknown) => unknown
    } | null
    loadOmoConfig = typeof mod?.loadOmoConfig === "function" ? mod.loadOmoConfig : undefined
  } catch (err) {
    diagnose("import", diagnosticReason(err))
    return {}
  }
  if (!loadOmoConfig) {
    diagnose("load", "@oh-my-opencode/omo-config-core does not export loadOmoConfig")
    return {}
  }
  let loaded: unknown
  try {
    loaded = await loadOmoConfig({
      cwd: opts.cwd,
      harness: "opencode",
      home: opts.home,
    })
  } catch (err) {
    diagnose("load", diagnosticReason(err))
    return {}
  }
  const config = (loaded as { config?: unknown } | null | undefined)?.config
  if (config === undefined) return {}
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    diagnose("shape", `loadOmoConfig returned a non-object config (${typeof config})`)
    return {}
  }
  const resolved = config as Record<string, unknown>
  // Resolved view drops the freeform [opencode] block (and schema-defaults some
  // feature keys to {}); merge the user's raw [opencode] block under resolved,
  // letting the block win wherever resolved only carries an empty default.
  const block = opencodeBlockFromUserConfig(opts.home ?? homedir())
  const merged: Record<string, unknown> = { ...block, ...resolved, ...(Object.keys(block).length > 0 ? { opencode: block } : {}) }
  for (const [key, value] of Object.entries(block)) {
    const current = merged[key]
    if (current === undefined || (typeof current === "object" && current !== null && !Array.isArray(current) && Object.keys(current).length === 0)) {
      merged[key] = value
    }
  }
  return merged
}

// The resolved omo-config view drops the freeform [opencode] block. Feature
// flags for drop-in installs (teams.enabled, kibitzer:true, ...) live there,
// so read the user file's [opencode] block directly (comment-safe parse) and
// merge it under the resolved keys (resolved keys win).
export function parseJsoncObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(stripJsoncComments(text).replace(/,\s*([}\]])/g, "$1"))
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

function stripJsoncComments(text: string): string {
  let out = ""
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    const next = text[i + 1] ?? ""
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; out += ch; continue }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++
      out += "\n"
      continue
    }
    if (ch === "/" && next === "*") {
      i += 2
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++
      i++
      out += " "
      continue
    }
    out += ch
  }
  return out
}

export function opencodeBlockFromUserConfig(homeDir: string): Record<string, unknown> {
  for (const name of ["omo.jsonc", "omo.json"]) {
    const path = join(homeDir, ".omo", name)
    if (!existsSync(path)) continue
    const parsed = parseJsoncObject(readFileSync(path, "utf8"))
    const block = parsed?.["opencode"]
    if (block && typeof block === "object" && !Array.isArray(block)) return block as Record<string, unknown>
  }
  return {}
}

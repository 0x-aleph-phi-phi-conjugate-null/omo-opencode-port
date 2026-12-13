import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs"
import { homedir, userInfo } from "node:os"
import { dirname, join, resolve } from "node:path"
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

const UNSAFE_CONFIG_KEYS = new Set(["__proto__", "constructor", "prototype"])

function isPlainConfigRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// Deep copy dropping prototype-pollution keys at every level (core merge
// semantics: plain objects deep-merge, scalars and arrays replace).
export function sanitizeConfigValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => sanitizeConfigValue(entry))
  if (!isPlainConfigRecord(value)) return value
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) {
    if (UNSAFE_CONFIG_KEYS.has(k)) continue
    out[k] = sanitizeConfigValue(v)
  }
  return out
}

export function mergeConfigRecords(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(base)) {
    if (UNSAFE_CONFIG_KEYS.has(k)) continue
    result[k] = sanitizeConfigValue(v)
  }
  for (const [k, v] of Object.entries(override)) {
    if (UNSAFE_CONFIG_KEYS.has(k)) continue
    const safe = sanitizeConfigValue(v)
    const current = result[k]
    result[k] = isPlainConfigRecord(current) && isPlainConfigRecord(safe) ? mergeConfigRecords(current, safe) : safe
  }
  return result
}

function stripProtectedPaths(block: Record<string, unknown>): Record<string, unknown> {
  const clone = sanitizeConfigValue(block) as Record<string, unknown>
  for (const key of PROTECTED_KEYS) deletePath(clone, key)
  return clone
}

// Mirror the freeform [opencode] block onto top-level durable keys so
// feature contexts (which read durableConfig[feature.name]) see sections
// that the strict core schema pruned from the resolved view.
function mirrorOpencodeBlock(durable: Record<string, unknown>): void {
  for (const blockKey of ["opencode", "[opencode]"]) {
    const block = durable[blockKey]
    if (!isPlainConfigRecord(block)) continue
    for (const [k, v] of Object.entries(block)) {
      if (UNSAFE_CONFIG_KEYS.has(k) || k === "opencode" || k === "[opencode]") continue
      const current = durable[k]
      durable[k] = isPlainConfigRecord(current) && isPlainConfigRecord(v) ? mergeConfigRecords(current, v) : sanitizeConfigValue(v)
    }
  }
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
  const durable = sanitizeConfigValue(input.durable ?? {}) as Record<string, unknown>
  mirrorOpencodeBlock(durable)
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
    // omo-config-core takes the home through env.HOME; a bare `home` field is
    // ignored by the loader, so forward an explicit home the core way.
    loaded = await loadOmoConfig({
      cwd: opts.cwd,
      harness: "opencode",
      ...(opts.home !== undefined ? { env: { ...process.env, HOME: opts.home } } : {}),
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
  // The resolved view folds the canonical "[opencode]" block over the base
  // and then prunes every key the strict core schema does not know, so
  // freeform feature sections (fallback, openclaw, ...) vanish there. The
  // unbracketed "opencode" spelling is stripped even earlier, as an unknown
  // layer key. Rebuild the block from the raw layer files instead, in layer
  // order (user first, walked projects farthest-first so the nearest project
  // wins), and deep-merge it over the resolved view. Protected keys are
  // stripped from project layers only, keeping them user-layer-only.
  const homeDir = opts.home ?? homedir()
  const refs = unionLayerRefs(discoverLayerRefs(opts.cwd, homeDir), layerRefsFromLoaded(loaded))
  const block = effectiveOpencodeBlock(refs, profileFromLoaded(loaded), layerDocsFromLoaded(loaded))
  const merged = mergeConfigRecords(resolved, block)
  if (Object.keys(block).length > 0) merged["opencode"] = sanitizeConfigValue(block) as Record<string, unknown>
  return merged
}

interface RawConfigLayerRef {
  path: string
  scope: "user" | "project"
}

function profileFromLoaded(loaded: unknown): string | undefined {
  const profile = (loaded as { profile?: unknown } | null | undefined)?.profile
  return typeof profile === "string" && profile.length > 0 ? profile : undefined
}

function layerRefsFromLoaded(loaded: unknown): RawConfigLayerRef[] {
  const layers = (loaded as { layers?: unknown } | null | undefined)?.layers
  if (!Array.isArray(layers)) return []
  const out: RawConfigLayerRef[] = []
  for (const layer of layers) {
    const source = (layer as { source?: { path?: unknown; scope?: unknown } } | null)?.source
    if (typeof source?.path !== "string") continue
    if (source.scope !== "user" && source.scope !== "project") continue
    out.push({ path: source.path, scope: source.scope })
  }
  return out
}

function layerDocsFromLoaded(loaded: unknown): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>()
  const layers = (loaded as { layers?: unknown } | null | undefined)?.layers
  if (!Array.isArray(layers)) return out
  for (const layer of layers) {
    const rec = layer as { config?: unknown; source?: { path?: unknown } } | null
    if (typeof rec?.source?.path === "string" && isPlainConfigRecord(rec.config)) out.set(resolve(rec.source.path), rec.config)
  }
  return out
}

// Own discovery mirrors omo-config-core's paths (user layer at <home>/.omo,
// project layers walked from cwd up to but excluding the home boundary,
// symlinked project .omo targets refused). Core-loaded layer refs are unioned
// on top so engine agent-dir user layers the home walk cannot see still apply.
function discoverLayerRefs(cwd: string, homeDir: string): RawConfigLayerRef[] {
  const refs: RawConfigLayerRef[] = []
  for (const name of ["omo.jsonc", "omo.json"]) {
    const path = join(homeDir, ".omo", name)
    if (existsSync(path)) {
      refs.push({ path, scope: "user" })
      break
    }
  }
  const boundaryDirs = new Set([resolve(homeDir)])
  try {
    boundaryDirs.add(resolve(userInfo().homedir))
  } catch {
    // account home unavailable: the configured home boundary still applies
  }
  const realBoundaryDirs = new Set([...boundaryDirs].map((p) => realpathOrSelf(p)))
  const nearestFirst: RawConfigLayerRef[] = []
  let current = resolve(cwd)
  for (let depth = 0; depth < 256; depth += 1) {
    if (boundaryDirs.has(current) || realBoundaryDirs.has(realpathOrSelf(current))) break
    const omoDir = join(current, ".omo")
    if (!isSymlinkedPath(omoDir)) {
      for (const name of ["omo.jsonc", "omo.json"]) {
        const path = join(omoDir, name)
        if (existsSync(path) && !isSymlinkedPath(path)) {
          nearestFirst.push({ path, scope: "project" })
          break
        }
      }
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  refs.push(...nearestFirst.reverse())
  return refs
}

function isSymlinkedPath(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

function unionLayerRefs(own: RawConfigLayerRef[], core: RawConfigLayerRef[]): RawConfigLayerRef[] {
  const refs = [...own]
  const seen = new Set(refs.map((r) => resolve(r.path)))
  for (const ref of core) {
    const key = resolve(ref.path)
    if (seen.has(key)) continue
    seen.add(key)
    if (ref.scope === "user") {
      const firstProject = refs.findIndex((r) => r.scope === "project")
      if (firstProject === -1) refs.push(ref)
      else refs.splice(firstProject, 0, ref)
    } else {
      refs.push(ref)
    }
  }
  return refs
}

function recordAt(container: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = container[key]
  return isPlainConfigRecord(value) ? value : {}
}

// Both spellings are accepted: the canonical "[opencode]" wins per key over
// the unbracketed "opencode" spelling this port historically read.
function harnessBlockOf(container: Record<string, unknown>): Record<string, unknown> {
  return mergeConfigRecords(recordAt(container, "opencode"), recordAt(container, "[opencode]"))
}

function blocksFromDocument(doc: Record<string, unknown>, profile: string | undefined): { base: Record<string, unknown>; profile: Record<string, unknown> } {
  return {
    base: harnessBlockOf(doc),
    profile: profile === undefined ? {} : harnessBlockOf(recordAt(recordAt(doc, "profiles"), profile)),
  }
}

function effectiveOpencodeBlock(
  refs: RawConfigLayerRef[],
  profile: string | undefined,
  fallbackDocs: Map<string, Record<string, unknown>>,
): Record<string, unknown> {
  let userBase: Record<string, unknown> = {}
  let userProfile: Record<string, unknown> = {}
  let projectBase: Record<string, unknown> = {}
  let projectProfile: Record<string, unknown> = {}
  for (const ref of refs) {
    let doc: Record<string, unknown> | undefined
    try {
      doc = parseJsoncObject(readFileSync(ref.path, "utf8"))
    } catch {
      doc = undefined
    }
    doc ??= fallbackDocs.get(resolve(ref.path))
    if (!doc) continue
    const blocks = blocksFromDocument(doc, profile)
    if (ref.scope === "user") {
      userBase = mergeConfigRecords(userBase, blocks.base)
      userProfile = mergeConfigRecords(userProfile, blocks.profile)
    } else {
      projectBase = mergeConfigRecords(projectBase, blocks.base)
      projectProfile = mergeConfigRecords(projectProfile, blocks.profile)
    }
  }
  // Profile phase folds after the base harness phase (core resolution order);
  // project contributions to protected keys never enter either phase.
  const ordered = mergeConfigRecords(mergeConfigRecords(userBase, stripProtectedPaths(projectBase)), mergeConfigRecords(userProfile, stripProtectedPaths(projectProfile)))
  return ordered
}

// The resolved omo-config view drops the freeform [opencode] block. Feature
// flags for drop-in installs (teams.enabled, kibitzer:true, ...) live there,
// so layer files are also read directly (comment-safe parse) by
// loadDurableConfig; both the "[opencode]" and "opencode" spellings count.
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
    let parsed: Record<string, unknown> | undefined
    try {
      parsed = parseJsoncObject(readFileSync(path, "utf8"))
    } catch {
      continue
    }
    if (!parsed) continue
    const block = harnessBlockOf(parsed)
    if (Object.keys(block).length > 0) return block
  }
  return {}
}

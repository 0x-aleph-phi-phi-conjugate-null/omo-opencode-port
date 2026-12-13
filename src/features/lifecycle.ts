import { existsSync, readFileSync, readdirSync, statSync, type Dirent } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { defineFeature, type MicroFeature } from "../kernel/micro-feature.ts"
import { LocalEngineLocator } from "./computer-use.ts"

// lifecycle: doctor/setup/update microlith. Checks are pure data-in/data-out;
// the companion CLI in src/cli/main.ts renders them. Update is print-only:
// upstream is the updater of record for this port. Default doctor deps are
// REAL probes (computeDefaultDoctorDeps): staged skills are counted on disk,
// the engine is locator-candidate existence only (no spawn), and the durable
// config is parsed when present. Tests inject deps to stay hermetic.

export type DoctorCheckStatus = "pass" | "warn" | "fail"
export interface DoctorDeps {
  censusNames: string[]
  skillsStaged: boolean
  engineAvailable: boolean
  configValid: boolean
  credentialStoreAvailable?: boolean
  configNote?: string
}
export interface DoctorCheckResult { id: string; status: DoctorCheckStatus; detail: string }
export interface DoctorCheck { id: string; run(deps: DoctorDeps): DoctorCheckResult }
export interface DoctorReport { checks: DoctorCheckResult[]; ok: boolean }
export const EXCLUDED_NAME_PATTERN = /omo_desktop_toolkit|omo_browser_bridge|remote_attach|omo_remote|^monitor($|_)|btw-side|btw_side|^btw$/

function checkResult(id: string, passed: boolean, passDetail: string, failDetail: string): DoctorCheckResult {
  return passed ? { id, status: "pass", detail: passDetail } : { id, status: "fail", detail: failDetail }
}

export const CHECKS: DoctorCheck[] = [
  {
    id: "config-valid",
    run: (d) =>
      d.configValid
        ? { id: "config-valid", status: "pass" as const, detail: d.configNote ?? "configuration is valid" }
        : { id: "config-valid", status: "fail" as const, detail: "configuration is invalid" },
  },
  {
    id: "credential-store",
    run: (d) =>
      d.credentialStoreAvailable
        ? { id: "credential-store", status: "pass", detail: "credential store is available" }
        : { id: "credential-store", status: "warn", detail: "no keystore available; credentials will not persist in a secure store" },
  },
  { id: "engine-probe", run: (d) => checkResult("engine-probe", d.engineAvailable, "engine is available", "engine is not available") },
  { id: "skills-staged", run: (d) => checkResult("skills-staged", d.skillsStaged, "skills are staged", "skills are not staged; run setup") },
  {
    id: "exclusions-absent",
    run: (d) => {
      const hits = d.censusNames.filter((name) => EXCLUDED_NAME_PATTERN.test(name))
      return hits.length > 0
        ? { id: "exclusions-absent", status: "fail", detail: `excluded names present: ${hits.join(", ")}` }
        : { id: "exclusions-absent", status: "pass", detail: "no excluded tool or agent names present" }
    },
  },
]

const HERE = dirname(fileURLToPath(import.meta.url))
// src/features (dev) and dist/ (bundle) layouts differ by one level; pick the
// first root that actually has staged assets so doctor probes work in both.
function pickPackageRoot(): string {
  const candidates = [join(HERE, "..", ".."), join(HERE, "..")]
  for (const c of candidates) if (existsSync(join(c, "assets", "skills"))) return c
  return candidates[0]!
}
const PACKAGE_ROOT = pickPackageRoot()

export const EXPECTED_STAGED_SKILL_COUNT = 27

export interface ComputeDefaultDoctorDepsOptions {
  root?: string
  packageRoot?: string
  assetsDir?: string
  assetsRoot?: string
  skillsDir?: string
  skillsRoot?: string
  homeDir?: string
  configPath?: string
  env?: NodeJS.ProcessEnv
  censusNames?: string[]
  engineCandidatePaths?: readonly string[]
  candidatePaths?: readonly string[]
  pathExists?: (path: string) => boolean
}

function isFileAt(path: string): boolean {
  try { return statSync(path).isFile() } catch { return false }
}

function countStagedSkills(skillsDir: string): number {
  let entries: Dirent[]
  try { entries = readdirSync(skillsDir, { withFileTypes: true }) } catch { return 0 }
  let count = 0
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (isFileAt(join(skillsDir, entry.name, "SKILL.md"))) count += 1
    } else if (entry.isFile() && entry.name === "SKILL.md") {
      count += 1
    }
  }
  return count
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

function dropTrailingCommas(text: string): string {
  let out = ""
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; out += ch; continue }
    if (ch === ",") {
      let j = i + 1
      while (j < text.length && /\s/.test(text[j]!)) j++
      const after = text[j] ?? ""
      if (after === "}" || after === "]") continue
    }
    out += ch
  }
  return out
}

function probeDurableConfig(configPath: string | undefined, homeDir: string): { valid: boolean; note?: string } {
  const candidates = configPath ? [configPath] : [join(homeDir, ".omo", "omo.jsonc"), join(homeDir, ".omo", "omo.json")]
  const found = candidates.find((candidate) => isFileAt(candidate))
  if (!found) return { valid: true, note: "no durable config found; defaults are valid" }
  let text: string
  try { text = readFileSync(found, "utf8") } catch { return { valid: false } }
  if (text.trim() === "") return { valid: true, note: "durable config is empty; defaults are valid" }
  try {
    const parsed: unknown = JSON.parse(dropTrailingCommas(stripJsoncComments(text)))
    return isRecord(parsed) ? { valid: true } : { valid: false }
  } catch {
    return { valid: false }
  }
}

function probeEngineAvailable(options: ComputeDefaultDoctorDepsOptions): boolean {
  try {
    const locator = new LocalEngineLocator({
      env: options.env,
      homeDir: options.homeDir,
      candidatePaths: options.engineCandidatePaths ?? options.candidatePaths,
      existsSync: options.pathExists,
    })
    const exists = options.pathExists ?? existsSync
    // Cheap sync existence only: candidatePaths() never spawns the binary.
    return locator.candidatePaths().some((candidate) => {
      try { return exists(candidate) && statSync(candidate).isFile() } catch { return false }
    })
  } catch {
    return false
  }
}

export function computeDefaultDoctorDeps(options: ComputeDefaultDoctorDepsOptions = {}): DoctorDeps {
  const packageRoot = options.packageRoot ?? options.root ?? PACKAGE_ROOT
  const assetsDir = options.assetsDir ?? options.assetsRoot ?? join(packageRoot, "assets")
  const skillsDir = options.skillsDir ?? options.skillsRoot ?? join(assetsDir, "skills")
  const homeDir = options.homeDir ?? homedir()
  const config = probeDurableConfig(options.configPath, homeDir)
  return {
    censusNames: options.censusNames ?? [],
    skillsStaged: countStagedSkills(skillsDir) >= EXPECTED_STAGED_SKILL_COUNT,
    engineAvailable: probeEngineAvailable({ ...options, homeDir }),
    configValid: config.valid,
    ...(config.note ? { configNote: config.note } : {}),
    credentialStoreAvailable: false,
  }
}

// Computed once at module load from the real filesystem (same probes as
// computeDefaultDoctorDeps); kept for existing importers. Fresh CLI/feature
// runs call computeDefaultDoctorDeps() again instead of trusting this snapshot.
export const DEFAULT_DOCTOR_DEPS: DoctorDeps = computeDefaultDoctorDeps()

export function runDoctor(deps: DoctorDeps): DoctorReport {
  const checks = CHECKS.map((check) => check.run(deps))
  return { checks, ok: checks.every((check) => check.status !== "fail") }
}

export type SetupStageId = "detect" | "credentials" | "assets" | "providers" | "model-choices"
export const SETUP_STAGES: SetupStageId[] = ["detect", "credentials", "assets", "providers", "model-choices"]
export interface SetupSources { accounts: boolean; models: boolean; skills: boolean; mcp: boolean }
export interface SetupInput { sources: SetupSources }
export interface SetupStage { id: SetupStageId; skip: boolean; skipped: boolean; reason: string }
export interface SetupPlan { stages: SetupStage[]; notes: string[] }

export function setupPlan(input: SetupInput): SetupPlan {
  const s = input.sources
  const stage = (id: SetupStageId, skip: boolean, skipReason: string, runReason: string): SetupStage =>
    ({ id, skip, skipped: skip, reason: skip ? skipReason : runReason })
  return {
    stages: [
      stage("detect", false, "", "always detects existing configuration and sources"),
      stage("credentials", !s.accounts, "no account source selected", "account source selected (OAuth tokens are never imported)"),
      stage("assets", !s.skills && !s.mcp, "no skills or MCP source selected", "skills or MCP assets selected"),
      stage("providers", !s.accounts && !s.models, "no account or model source selected", "account or model source selected"),
      stage("model-choices", !s.models, "no model source selected", "model source selected"),
    ],
    notes: [
      "OAuth tokens are never imported; sign in fresh on this device instead",
      "setup runs interactively; preview with the companion CLI: setup --dry-run",
    ],
  }
}

export type UpdateAction = "current" | "update-available" | "unknown"
export interface UpdatePlan { action: UpdateAction; print: string }

export function updatePlan(current: string, latest: string | null): UpdatePlan {
  const cur = current.trim()
  const lat = (latest ?? "").trim()
  const strip = (v: string): string => (v.startsWith("v") ? v.slice(1) : v)
  if (!cur || !lat) {
    return { action: "unknown", print: `update status unknown (current: ${cur || "unknown"}): latest version unavailable; upstream is the updater of record (print-only)` }
  }
  if (strip(cur) === strip(lat)) {
    return { action: "current", print: `current: ${cur} (latest: ${lat}); upstream is the updater of record (print-only)` }
  }
  return { action: "update-available", print: `update available: ${cur} -> ${lat}; upstream is the updater of record (print-only)` }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function doctorDepsFrom(value: unknown): Partial<DoctorDeps> {
  if (!isRecord(value)) return {}
  const out: Partial<DoctorDeps> = {}
  const census = value["censusNames"]
  if (Array.isArray(census)) out.censusNames = census.filter((n): n is string => typeof n === "string")
  if (typeof value["skillsStaged"] === "boolean") out.skillsStaged = value["skillsStaged"]
  if (typeof value["engineAvailable"] === "boolean") out.engineAvailable = value["engineAvailable"]
  if (typeof value["configValid"] === "boolean") out.configValid = value["configValid"]
  if (typeof value["configNote"] === "string") out.configNote = value["configNote"]
  for (const key of ["credentialStoreAvailable", "hasCredentialStore", "keystoreAvailable", "credentialStore"]) {
    if (typeof value[key] === "boolean") { out.credentialStoreAvailable = value[key]; break }
  }
  return out
}

const DOCTOR_SERVICE_KEYS = ["lifecycle", "doctorDeps", "lifecycleDeps"] as const

function resolveDoctorDeps(services: Map<string, unknown>, overrides: Partial<DoctorDeps>): DoctorDeps {
  const merged: DoctorDeps = { ...computeDefaultDoctorDeps() }
  for (const key of DOCTOR_SERVICE_KEYS) Object.assign(merged, doctorDepsFrom(services.get(key)))
  Object.assign(merged, overrides)
  return merged
}

function setupInputFrom(args: Record<string, unknown>): SetupInput {
  const nested = isRecord(args["sources"]) ? args["sources"] : args
  const bool = (key: string): boolean => (typeof nested[key] === "boolean" ? nested[key] : true)
  return { sources: { accounts: bool("accounts"), models: bool("models"), skills: bool("skills"), mcp: bool("mcp") } }
}

function stringField(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) if (typeof record[key] === "string") return record[key]
  return undefined
}

export function createLifecycleFeature(): MicroFeature {
  return defineFeature({
    name: "lifecycle",
    apiVersion: 1,
    claims: { tools: ["doctor", "setup_plan", "update_status"] },
    init(ctx) {
      return {
        tools: {
          doctor: {
            description: "Run lifecycle doctor checks: config, credential store, engine, staged skills, exclusions.",
            args: {},
            async execute(args: Record<string, unknown>) {
              return runDoctor(resolveDoctorDeps(ctx.services, doctorDepsFrom(args)))
            },
          },
          setup_plan: {
            description: "Return the ordered setup plan with skip flags. OAuth tokens are never imported.",
            args: {},
            async execute(args: Record<string, unknown>) {
              return setupPlan(setupInputFrom(args))
            },
          },
          update_status: {
            description: "Report update status (print-only; upstream is the updater of record).",
            args: {},
            async execute(args: Record<string, unknown>) {
              const serviceRecord: Record<string, unknown> = {}
              for (const key of [...DOCTOR_SERVICE_KEYS, "update"]) {
                const value = ctx.services.get(key)
                if (isRecord(value)) Object.assign(serviceRecord, value)
              }
              const current = stringField(args, ["current", "currentVersion"]) ?? stringField(serviceRecord, ["currentVersion", "current"]) ?? "0.1.0"
              const latest = stringField(args, ["latest", "latestVersion"]) ?? stringField(serviceRecord, ["latestVersion", "latest"]) ?? null
              return updatePlan(current, latest)
            },
          },
        },
      }
    },
  })
}

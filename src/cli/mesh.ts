import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { loadRegistry as defaultLoadRegistry, registryPath, type DeviceRecord } from "../daemon/registry.ts"
import {
  MESH_HOST_BINARY,
  defaultMeshHostProbe,
  meshRosterPath,
  parseRosterJsonl,
  type MeshHostPresence,
  type MeshHostProbe,
  type MeshHostProbeResult,
} from "../features/mesh-pairing.ts"
import { CLI_SECRET_REFUSAL, hasSecretCliArg } from "../features/sync-ceremonies.ts"
import { canonicalAgentDir } from "../kernel/paths.ts"

// Mesh CLI ceremonies (DORI-COMPAT-PLAN sections 2.6 mesh row, 3.6 W5a,
// 5 K3). AGPL boundary (section 2.1): no doriterm code, constants, or state
// layout are used here. The stock external doriface-host binary is driven
// by argv only, as mere aggregation over a process boundary; users install
// it via the upstream installer.
//
// Documented binary argv shape (assumption, adjustable in MESH_HOST_VERBS):
//   doriface-host pair [--device <id>] [--name <label>]   (secret line on stdin)
//   doriface-host join [--device <id>]                    (join code line on stdin)
//   doriface-host revoke <deviceID>                       (no secret material)
// pair and join read their secret/code material from exactly one line via
// deps.readSecretLine and forward it to the child process stdin only. The
// secret never appears in argv, output lines, or error details (host output
// is redacted before display). revoke needs only the non-secret deviceID.
//
// Sync contract: this mirrors the sync runCli dispatch in src/cli/main.ts.
// The default runner is spawnSync with shell:false (argv arrays only), the
// default probe is the sync mesh-pairing probe, and the registry loader is
// the sync daemon registry loader. Promise-returning deps are refused or
// degraded rather than awaited, because a sync CliResult cannot await them;
// the real-main integrator supplies a synchronous stdin secret reader (for
// example pre-read in the async main guard and injected as a sync reader).

export const MESH_SUBCOMMANDS = ["status", "pair", "join", "revoke"] as const
export type MeshSubcommand = (typeof MESH_SUBCOMMANDS)[number]
export type MeshCeremonySubcommand = Exclude<MeshSubcommand, "status">

export const MESH_HOST_VERBS = {
  pair: "pair",
  join: "join",
  revoke: "revoke",
} as const

export const MESH_PAIR_PROMPT = "enter pairing secret (not echoed): " as const
export const MESH_JOIN_PROMPT = "enter join code (not echoed): " as const

const MESH_SECRET_FLAG_MARKERS = ["code", "pin", "secret", "token", "password", "passphrase", "phrase", "key"] as const

/** True when any flag names pairing secret/code material. The value is never inspected or echoed. */
export function hasMeshSecretCliArg(args: readonly string[]): boolean {
  if (hasSecretCliArg(args)) return true
  return args.some((arg) => {
    if (!arg.startsWith("--")) return false
    const name = arg.slice(2).split("=")[0]?.toLowerCase() ?? ""
    return MESH_SECRET_FLAG_MARKERS.some((marker) => name.includes(marker))
  })
}

export const MESH_USAGE: readonly string[] = [
  "usage: omo-port mesh status|pair|join|revoke [options]",
  "mesh commands: status | pair [--device <id>] [--name <label>] | join [--device <id>] | revoke <deviceID>|--device <id>",
]

export interface MeshCliResult {
  code: number
  lines: string[]
}

/** spawnSync-shaped result: exit status plus captured output (or a spawn error). */
export interface MeshRunResult {
  status?: number | null
  stdout?: string | Buffer | null
  stderr?: string | Buffer | null
  error?: Error | string | null
}

export interface MeshRunnerOptions {
  /** Exact stdin bytes for the child process (secret line plus newline, or empty). */
  input: string
}

/** argv runner: (command, args, {input}) -> {status, stdout, stderr, error}. Never a shell string. */
export type MeshRunner = (
  command: string,
  args: readonly string[],
  options: MeshRunnerOptions,
) => MeshRunResult

/** Synchronous stdin secret reader. The prompt is display text; the returned line is secret material. */
export type MeshReadSecretLine = (prompt: string) => string

export interface MeshCliDeps {
  isTTY?: boolean
  stdinIsTTY?: boolean
  /** Explicit agent dir; absent falls back through the aliases below, then canonicalAgentDir. */
  agentDir?: string
  meshAgentDir?: string
  daemonAgentDir?: string
  syncAgentDir?: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  /** External host binary name or path; defaults to doriface-host. */
  hostBinary?: string
  binary?: string
  /** Injected doriface-host presence/version probe (sync result used; see mesh-pairing). */
  hostProbe?: MeshHostProbe
  probeHost?: MeshHostProbe
  dorifaceHostProbe?: MeshHostProbe
  probeDorifaceHost?: MeshHostProbe
  hostPresenceProbe?: MeshHostProbe
  /** Injected daemon registry loader; defaults to daemon/registry.ts loadRegistry. */
  loadRegistry?: (agentDir: string) => readonly DeviceRecord[]
  registryLoader?: (agentDir: string) => readonly DeviceRecord[]
  /** Injected argv runner; defaults to spawnSync(command, args, {shell:false, input}). */
  runner?: MeshRunner
  argvRunner?: MeshRunner
  commandRunner?: MeshRunner
  spawnSyncImpl?: MeshRunner
  /** Injected stdin secret reader for pair/join. Never argv, never echoed. */
  readSecretLine?: MeshReadSecretLine
  /** Alias for readSecretLine (the CliDeps.readLine name in src/cli/main.ts). */
  readLine?: MeshReadSecretLine
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    isRecord(value) &&
    typeof (value as { then?: unknown })["then"] === "function"
  )
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8")
  return ""
}

function redactSecret(text: string, secret: string): string {
  if (secret === "") return text
  return text.split(secret).join("[redacted]")
}

/** First non-empty line of host/error output, secret-redacted, one line, capped. */
function detailLine(raw: unknown, secret: string): string {
  const text = redactSecret(textOf(raw), secret)
  const first = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== "")
  if (first === undefined) return ""
  return first.replace(/\s+/g, " ").slice(0, 200)
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "string") return error
  return String(error)
}

interface ParsedMeshArgs {
  positional?: string
  flags: Map<string, string>
}

function parseMeshArgs(args: readonly string[]): ParsedMeshArgs {
  const flags = new Map<string, string>()
  let positional: string | undefined
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] ?? ""
    if (!token.startsWith("--")) {
      positional ??= token
      continue
    }
    const body = token.slice(2)
    const eq = body.indexOf("=")
    const name = (eq >= 0 ? body.slice(0, eq) : body).toLowerCase()
    let value = eq >= 0 ? body.slice(eq + 1) : undefined
    if (value === undefined) {
      const next = args[index + 1]
      if (next !== undefined && !next.startsWith("--")) {
        value = next
        index += 1
      }
    }
    if (value !== undefined) flags.set(name, value)
  }
  return { positional, flags }
}

function flagValue(flags: ReadonlyMap<string, string>, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = flags.get(name)
    if (value !== undefined && value !== "") return value
  }
  return undefined
}

function resolveAgentDir(deps: MeshCliDeps, flags: ReadonlyMap<string, string>): string {
  return (
    flagValue(flags, "agent-dir") ??
    deps.agentDir ??
    deps.meshAgentDir ??
    deps.daemonAgentDir ??
    deps.syncAgentDir ??
    (deps.homeDir ? join(deps.homeDir, ".omo", "agent") : canonicalAgentDir(deps.env ?? process.env))
  )
}

function resolveIsTTY(deps: MeshCliDeps): boolean {
  // Pure default is false (safe refusal); the main guard passes the real TTY state.
  return deps.isTTY ?? deps.stdinIsTTY ?? false
}

function resolveHostBinary(deps: MeshCliDeps): string {
  const candidate = deps.hostBinary ?? deps.binary
  if (typeof candidate === "string" && candidate.trim() !== "" && !/[\u0000-\u001f\u007f]/.test(candidate)) {
    return candidate
  }
  return MESH_HOST_BINARY
}

function hostnameOf(deps: MeshCliDeps): MeshHostProbe {
  return (
    deps.hostProbe ??
    deps.probeHost ??
    deps.dorifaceHostProbe ??
    deps.probeDorifaceHost ??
    deps.hostPresenceProbe ??
    defaultMeshHostProbe
  )
}

function resolveRunner(deps: MeshCliDeps): MeshRunner {
  return deps.runner ?? deps.argvRunner ?? deps.commandRunner ?? deps.spawnSyncImpl ?? defaultMeshRunner
}

function resolveSecretReader(deps: MeshCliDeps): MeshReadSecretLine | undefined {
  return deps.readSecretLine ?? deps.readLine
}

/** Default runner: spawnSync argv arrays only, shell:false, secret via stdin input. */
export function defaultMeshRunner(command: string, args: readonly string[], options: MeshRunnerOptions): MeshRunResult {
  try {
    const result = spawnSync(command, [...args], {
      encoding: "utf8",
      shell: false,
      input: options.input,
      maxBuffer: 1024 * 1024,
    })
    return {
      status: typeof result.status === "number" ? result.status : null,
      stdout: String(result.stdout ?? ""),
      stderr: String(result.stderr ?? ""),
      ...(result.error !== undefined ? { error: result.error } : {}),
    }
  } catch (err) {
    return {
      status: null,
      stdout: "",
      stderr: "",
      error: err instanceof Error ? err : new Error(String(err)),
    }
  }
}

function strField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function sanitizeVersionText(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== "")
  if (firstLine === undefined) return undefined
  const text = firstLine.replace(/\s+/g, " ").slice(0, 80)
  return text === "" ? undefined : text
}

function normalizeHostProbeResult(raw: MeshHostProbeResult): MeshHostPresence {
  if (typeof raw === "boolean") return { binary: MESH_HOST_BINARY, present: raw }
  if (typeof raw === "string") {
    const version = sanitizeVersionText(raw)
    return version !== undefined
      ? { binary: MESH_HOST_BINARY, present: true, version }
      : { binary: MESH_HOST_BINARY, present: false }
  }
  if (!isRecord(raw)) return { binary: MESH_HOST_BINARY, present: false }
  const path = strField(raw["path"])
  const version = sanitizeVersionText(raw["version"] ?? undefined)
  const present =
    typeof raw["present"] === "boolean"
      ? raw["present"]
      : typeof raw["found"] === "boolean"
        ? raw["found"]
        : path !== undefined || version !== undefined
  return {
    binary: MESH_HOST_BINARY,
    present,
    ...(path !== undefined ? { path } : {}),
    ...(version !== undefined ? { version } : {}),
  }
}

interface ResolvedHost {
  host: MeshHostPresence
  probeError?: string
}

function resolveHost(deps: MeshCliDeps): ResolvedHost {
  const probe = hostnameOf(deps)
  try {
    const raw: unknown = probe()
    if (isThenable(raw)) {
      return {
        host: { binary: MESH_HOST_BINARY, present: false },
        probeError: "host probe returned an async result; synchronous CLI probe required",
      }
    }
    return { host: normalizeHostProbeResult(raw as MeshHostProbeResult) }
  } catch (err) {
    const detail = errorMessageOf(err).replace(/\s+/g, " ").trim().slice(0, 120)
    return {
      host: { binary: MESH_HOST_BINARY, present: false },
      probeError: detail === "" ? "unknown error" : detail,
    }
  }
}

function loadDevicesSync(deps: MeshCliDeps, agentDir: string): { devices: DeviceRecord[]; unreadable: boolean } {
  const loader = deps.loadRegistry ?? deps.registryLoader ?? defaultLoadRegistry
  try {
    const raw: unknown = loader(agentDir)
    if (isThenable(raw)) return { devices: [], unreadable: true }
    if (!Array.isArray(raw)) return { devices: [], unreadable: true }
    return { devices: [...(raw as DeviceRecord[])], unreadable: false }
  } catch {
    return { devices: [], unreadable: true }
  }
}

function runStatus(deps: MeshCliDeps, flags: ReadonlyMap<string, string>): MeshCliResult {
  const agentDir = resolveAgentDir(deps, flags)
  const degradedReasons: string[] = []
  const body: string[] = []

  const { host, probeError } = resolveHost(deps)
  if (host.present) {
    const pathText = host.path !== undefined ? ` at ${host.path}` : ""
    const versionText = host.version !== undefined ? ` (version ${host.version})` : ""
    body.push(`${MESH_HOST_BINARY}: present${pathText}${versionText}`)
  } else if (probeError !== undefined) {
    const reason = `degraded: ${MESH_HOST_BINARY} presence probe failed: ${probeError}`
    degradedReasons.push(reason)
    body.push(reason)
  } else {
    const reason = `degraded: ${MESH_HOST_BINARY} binary not found on PATH; mesh ceremonies are unavailable until ${MESH_HOST_BINARY} is installed (upstream installer)`
    degradedReasons.push(reason)
    body.push(reason)
  }

  const regPath = registryPath(agentDir)
  const { devices, unreadable } = loadDevicesSync(deps, agentDir)
  if (unreadable) {
    const reason = `degraded: device registry unreadable at ${regPath}`
    degradedReasons.push(reason)
    body.push(reason)
  }
  body.push(`mesh: ${devices.length} device(s) enrolled in daemon registry`)
  for (const device of devices) {
    // Registry pubkeys are enrollment material and are never printed here.
    const nameText = device.name !== undefined ? ` name: ${device.name}` : ""
    const hostText = device.host !== undefined ? ` host: ${device.host}` : ""
    body.push(`device ${device.deviceID}:${nameText}${hostText} lastSeen: ${device.lastSeenAt ?? device.enrolledAt}`)
  }

  const rosterPath = meshRosterPath(agentDir)
  let roster: ReturnType<typeof parseRosterJsonl> = []
  if (existsSync(rosterPath)) {
    let text = ""
    try {
      text = readFileSync(rosterPath, "utf8")
    } catch {
      const reason = `degraded: mesh roster unreadable at ${rosterPath}`
      degradedReasons.push(reason)
      body.push(reason)
    }
    roster = parseRosterJsonl(text)
  }
  body.push(`mesh: ${roster.length} roster record(s) at ${rosterPath}`)
  for (const record of roster) {
    const idText = record.deviceID ?? "(unknown device)"
    if (record.fingerprint !== undefined) {
      const statusText = record.status !== undefined ? ` status: ${record.status}` : ""
      body.push(`roster ${idText}: fingerprint ${record.fingerprint}${statusText}`)
    } else if (record.status !== undefined) {
      body.push(`roster ${idText}: status: ${record.status}`)
    } else {
      body.push(`roster ${idText}: no fingerprint recorded`)
    }
  }

  return {
    code: 0,
    lines: [`mesh status: ${degradedReasons.length > 0 ? "degraded" : "ok"}`, ...body],
  }
}

export function meshTtyRefusal(sub: MeshCeremonySubcommand): string {
  return `TTY required; mesh ${sub} is a TTY-only ceremony; run omo-port mesh ${sub} in a terminal (drives the external ${MESH_HOST_BINARY} binary; secret material is read from stdin, never CLI args or tools)`
}

function refuse(lines: string[]): MeshCliResult {
  return { code: 1, lines }
}

function isSafeDeviceID(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)
}

function isSafeLabel(value: string): boolean {
  return value !== "" && !value.startsWith("-") && !/[\u0000-\u001f\u007f]/.test(value)
}

type SecretRead =
  | { ok: true; secret: string }
  | { ok: false; result: MeshCliResult }

function readCeremonySecret(deps: MeshCliDeps, sub: "pair" | "join"): SecretRead {
  const label = sub === "pair" ? "pairing secret" : "join code"
  const reader = resolveSecretReader(deps)
  if (reader === undefined) {
    return {
      ok: false,
      result: refuse([
        `mesh ${sub}: refused; no stdin secret reader available; ${label} must be entered interactively on a TTY (never via CLI args)`,
      ]),
    }
  }
  let raw: unknown
  try {
    raw = reader(sub === "pair" ? MESH_PAIR_PROMPT : MESH_JOIN_PROMPT)
  } catch {
    return { ok: false, result: refuse([`mesh ${sub}: refused; ${label} could not be read from stdin`]) }
  }
  if (isThenable(raw)) {
    return {
      ok: false,
      result: refuse([`mesh ${sub}: refused; ${label} reader returned an async result; mesh CLI requires a synchronous stdin reader`]),
    }
  }
  if (typeof raw !== "string") {
    return { ok: false, result: refuse([`mesh ${sub}: refused; ${label} empty; enter it on stdin (never via CLI args)`]) }
  }
  const secret = raw.replace(/\r?\n$/, "")
  if (secret.trim() === "") {
    return { ok: false, result: refuse([`mesh ${sub}: refused; ${label} empty; enter it on stdin (never via CLI args)`]) }
  }
  return { ok: true, secret }
}

function invokeHost(
  deps: MeshCliDeps,
  sub: MeshCeremonySubcommand,
  args: readonly string[],
  secret: string,
  contextLines: readonly string[],
): MeshCliResult {
  const command = resolveHostBinary(deps)
  const verb = MESH_HOST_VERBS[sub]
  const runner = resolveRunner(deps)
  const input = secret === "" ? "" : secret.endsWith("\n") ? secret : `${secret}\n`

  let raw: unknown
  try {
    raw = runner(command, [...args], { input })
  } catch (err) {
    const detail = detailLine(errorMessageOf(err), secret) || "unknown error"
    return refuse([`mesh ${sub}: refused; ${command} could not be started: ${detail}`])
  }
  if (isThenable(raw)) {
    return refuse([
      `mesh ${sub}: refused; ${command} runner returned an async result; mesh CLI requires a synchronous argv runner`,
    ])
  }

  let result: MeshRunResult
  if (typeof raw === "string" || raw instanceof Uint8Array) {
    result = { status: 0, stdout: textOf(raw), stderr: "" }
  } else if (!isRecord(raw)) {
    result = { status: 0, stdout: "", stderr: "" }
  } else {
    result = raw as MeshRunResult
  }

  if (result.error !== undefined && result.error !== null) {
    const detail = detailLine(errorMessageOf(result.error), secret) || "unknown error"
    return refuse([`mesh ${sub}: refused; ${command} binary unavailable: ${detail}`])
  }

  const status = result.status
  if (status !== undefined && status !== null && status !== 0) {
    const detail = detailLine(result.stderr ?? "", secret) || detailLine(result.stdout ?? "", secret)
    return refuse([
      `mesh ${sub}: refused; ${command} ${verb} exited ${status}`,
      ...(detail !== "" ? [`mesh ${sub} detail: ${detail}`] : []),
    ])
  }

  const doneWord = sub === "pair" ? "paired" : sub === "join" ? "joined" : "revoked"
  const secretNote =
    sub === "revoke"
      ? "no secret material handled"
      : sub === "pair"
        ? "pairing secret entered via stdin; not echoed"
        : "join code entered via stdin; not echoed"
  return {
    code: 0,
    lines: [`mesh ${sub}: ${doneWord} (${secretNote})`, ...contextLines],
  }
}

function runCeremony(
  sub: MeshCeremonySubcommand,
  argsAfterSub: readonly string[],
  deps: MeshCliDeps,
): MeshCliResult {
  if (!resolveIsTTY(deps)) return refuse([meshTtyRefusal(sub)])

  const { positional, flags } = parseMeshArgs(argsAfterSub)
  const deviceID = flagValue(flags, "device", "device-id") ?? positional
  const name = flagValue(flags, "name")

  if (deviceID !== undefined && !isSafeDeviceID(deviceID)) {
    return refuse([`mesh ${sub}: refused; deviceID must be a plain identifier`])
  }
  if (sub === "pair" && name !== undefined && !isSafeLabel(name)) {
    return refuse(["mesh pair: refused; --name must be a plain label (no leading dash or control characters)"])
  }

  const verb = MESH_HOST_VERBS[sub]

  if (sub === "revoke") {
    if (deviceID === undefined) {
      return refuse(["mesh revoke: refused; deviceID required (positional or --device <id>)"])
    }
    return invokeHost(deps, sub, [verb, deviceID], "", [`mesh revoke deviceID: ${deviceID}`])
  }

  const read = readCeremonySecret(deps, sub)
  if (!read.ok) return read.result

  const args: string[] = [verb]
  if (deviceID !== undefined) args.push("--device", deviceID)
  if (sub === "pair" && name !== undefined) args.push("--name", name)
  const contextLines: string[] = [
    ...(deviceID !== undefined ? [`mesh ${sub} deviceID: ${deviceID}`] : []),
    ...(sub === "pair" && name !== undefined ? [`mesh pair name: ${name}`] : []),
  ]
  return invokeHost(deps, sub, args, read.secret, contextLines)
}

/**
 * Mesh subcommand dispatch for `omo-port mesh ...`.
 * argv is the args after `mesh` (a leading literal "mesh" token is also
 * accepted). Returns a CliResult-shaped {code, lines} and never writes to
 * stdout, so the integrator branch in src/cli/main.ts is a plain dispatch.
 */
export function runMeshCli(argv: readonly string[], deps: MeshCliDeps = {}): MeshCliResult {
  const args = argv[0] === "mesh" ? argv.slice(1) : [...argv]
  const sub = args[0]
  const rest = args.slice(1)

  if (sub === undefined) return refuse([...MESH_USAGE])
  if (sub === "help" || sub === "-h" || sub === "--help") return { code: 0, lines: [...MESH_USAGE] }
  if (!(MESH_SUBCOMMANDS as readonly string[]).includes(sub)) {
    return refuse([`unknown mesh subcommand: ${sub}`, ...MESH_USAGE])
  }
  if (hasMeshSecretCliArg(rest)) return refuse([CLI_SECRET_REFUSAL])

  if (sub === "status") {
    return runStatus(deps, parseMeshArgs(rest).flags)
  }
  return runCeremony(sub as MeshCeremonySubcommand, rest, deps)
}

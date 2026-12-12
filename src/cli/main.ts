#!/usr/bin/env bun
import { createInterface } from "node:readline/promises"
import { join } from "node:path"
import { canonicalAgentDir } from "../kernel/paths.ts"
import { pullNoteSync, pushNoteSync, readE2eeStatus } from "../features/sync-e2ee.ts"
import {
  computeDefaultDoctorDeps,
  runDoctor,
  setupPlan,
  updatePlan,
  type DoctorDeps,
  type SetupInput,
} from "../features/lifecycle.ts"
import {
  CLI_SECRET_REFUSAL,
  PHRASE_PROMPT_SUBCOMMANDS,
  SYNC_PHRASE_PROMPT,
  SYNC_SUBCOMMANDS,
  SYNC_TTY_REFUSAL,
  hasSecretCliArg,
  runSyncCeremony,
  type SyncReadLine,
  type SyncSubcommand,
} from "../features/sync-ceremonies.ts"

// Companion CLI for the lifecycle microlith. Pure entry: runCli(argv, deps)
// returns { code, lines }; the import.meta.main guard at the bottom is the
// only place that writes to stdout or exits.

export interface CliDeps {
  isTTY?: boolean
  stdinIsTTY?: boolean
  doctorDeps?: DoctorDeps
  doctor?: DoctorDeps
  env?: NodeJS.ProcessEnv
  doctorHomeDir?: string
  doctorPackageRoot?: string
  doctorRoot?: string
  doctorAssetsDir?: string
  doctorSkillsDir?: string
  doctorConfigPath?: string
  currentVersion?: string
  latestVersion?: string | null
  setupInput?: SetupInput
  sources?: SetupInput["sources"]
  syncStateDir?: string
  homeDir?: string
  readLine?: SyncReadLine
  syncAgentDir?: string
  syncTransportDir?: string
  syncRepoDir?: string
  syncAgentId?: string
  syncDeviceID?: string
  syncSpaceId?: string
  syncNotePath?: string
}

export interface CliResult {
  code: number
  lines: string[]
}

const CURRENT_VERSION = "0.1.0"
const TTY_REFUSAL = SYNC_TTY_REFUSAL
const USAGE: string[] = [
  "usage: omo-port <command> [options]",
  "commands: doctor [--json] | setup [--dry-run] | update [--apply] | account status | sync enable|approve|recover|ownership|status|push|pull | thread list",
]

function normalizeArgv(argv: string[]): string[] {
  const [first, second] = argv
  const looksLikeRuntime =
    first !== undefined && second !== undefined && (first.includes("/") || first === "bun") && (second.includes("/") || /\.(ts|js|mjs)$/.test(second))
  return looksLikeRuntime ? argv.slice(2) : [...argv]
}

function resolveIsTTY(deps: CliDeps): boolean {
  // Pure default is false (safe refusal); the main guard passes the real TTY state.
  return deps.isTTY ?? deps.stdinIsTTY ?? false
}

function resolveDoctorDeps(deps: CliDeps): DoctorDeps {
  // Real probes by default (staged skills counted on disk, engine locator
  // candidates existence-checked, durable config parsed when present);
  // injected doctorDeps still win field-by-field for tests.
  const computed = computeDefaultDoctorDeps({
    homeDir: deps.doctorHomeDir ?? deps.homeDir,
    env: deps.env,
    packageRoot: deps.doctorPackageRoot ?? deps.doctorRoot,
    assetsDir: deps.doctorAssetsDir,
    skillsDir: deps.doctorSkillsDir,
    configPath: deps.doctorConfigPath,
  })
  return { ...computed, ...(deps.doctorDeps ?? deps.doctor ?? {}) }
}

type SetupInputShape = { sources: SetupInput["sources"] }

function resolveSetupInput(deps: CliDeps): SetupInputShape {
  if (deps.setupInput) return deps.setupInput
  if (deps.sources) return { sources: deps.sources }
  return { sources: { accounts: true, models: true, skills: true, mcp: true } }
}

function resolveSyncAgentDir(deps: CliDeps, flags: ReadonlyMap<string, string>): string {
  return (
    flags.get("agent-dir") ??
    deps.syncAgentDir ??
    deps.syncStateDir ??
    (deps.homeDir ? join(deps.homeDir, ".omo", "agent") : canonicalAgentDir())
  )
}

interface TransferArgs {
  positional?: string
  flags: Map<string, string>
}

function parseTransferArgs(args: readonly string[]): TransferArgs {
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
    const value = eq >= 0 ? body.slice(eq + 1) : args[index + 1]
    if (value !== undefined && !value.startsWith("--")) index += eq >= 0 ? 0 : 1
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

// Encrypted file-transport transfer (sync-e2ee). TTY-gated like the
// ceremonies: push/pull never run without a TTY. The sync engine boundary
// in sync-e2ee.ts keeps this synchronous entry point honest.
function runSyncTransfer(sub: "push" | "pull", argsAfterSub: readonly string[], deps: CliDeps, isTTY: boolean): CliResult {
  if (!isTTY) return { code: 1, lines: [SYNC_TTY_REFUSAL] }
  const { positional, flags } = parseTransferArgs(argsAfterSub)
  const agentDir = resolveSyncAgentDir(deps, flags)
  const transportDir =
    flagValue(flags, "transport", "transport-dir") ?? deps.syncTransportDir ?? process.env.OMO_SYNC_TRANSPORT_DIR ?? join(agentDir, "sync-transport")
  const agentId = flagValue(flags, "agent", "agent-id") ?? deps.syncAgentId ?? "default"
  const repoDir = flagValue(flags, "repo", "repo-dir") ?? deps.syncRepoDir ?? join(agentDir, "memory", "agents", agentId, "repo")
  const deviceID = flagValue(flags, "device", "device-id") ?? deps.syncDeviceID
  try {
    if (sub === "push") {
      const path = flagValue(flags, "path", "note") ?? positional ?? deps.syncNotePath
      if (!path) return { code: 1, lines: ["sync push: refused; note path required (positional, --path, or syncNotePath dep)"] }
      const result = pushNoteSync({
        agentDir, transportDir, repoDir, path,
        deviceID, spaceId: flagValue(flags, "space", "space-id") ?? deps.syncSpaceId,
      })
      return {
        code: 0,
        lines: [
          "sync push: pushed (e2ee file transport)",
          `sync path: ${result.path}`,
          `sync sha256: ${result.sha256}`,
          `sync recipients: ${result.recipients.join(",")}`,
          `sync space: ${result.spaceId}`,
        ],
      }
    }
    const result = pullNoteSync({ agentDir, transportDir, repoDir, deviceID })
    return {
      code: 0,
      lines: [
        "sync pull: pulled (e2ee file transport)",
        `sync path: ${result.path}`,
        `sync sha256: ${result.sha256}`,
        `sync sender: ${result.senderID}`,
        `sync space: ${result.spaceId}`,
      ],
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { code: 1, lines: [`sync ${sub}: refused; ${message}`] }
  }
}

export function runCli(argv: string[], deps: CliDeps = {}): CliResult {
  const args = normalizeArgv(argv)
  const [command, ...rest] = args
  const isTTY = resolveIsTTY(deps)

  if (command === undefined) return { code: 1, lines: [...USAGE] }
  if (command === "--help" || command === "-h" || command === "help") return { code: 0, lines: [...USAGE] }

  if (command === "doctor") {
    const report = runDoctor(resolveDoctorDeps(deps))
    if (rest.includes("--json")) return { code: report.ok ? 0 : 1, lines: [JSON.stringify(report)] }
    return {
      code: report.ok ? 0 : 1,
      lines: [...report.checks.map((check) => `${check.id}: ${check.status} - ${check.detail}`), `ok: ${report.ok}`],
    }
  }

  if (command === "setup") {
    const dryRun = rest.includes("--dry-run")
    if (!dryRun && !isTTY) {
      return { code: 1, lines: [`${TTY_REFUSAL}: refusing to run setup without a TTY; re-run with --dry-run to preview the plan`] }
    }
    const plan = setupPlan(resolveSetupInput(deps))
    return {
      code: 0,
      lines: [
        dryRun ? "setup plan (dry-run):" : "setup plan:",
        ...plan.stages.map((stage) => `${stage.id}: ${stage.skip ? "skip" : "run"} - ${stage.reason}`),
        ...plan.notes.map((note) => `note: ${note}`),
      ],
    }
  }

  if (command === "update") {
    const plan = updatePlan(deps.currentVersion ?? CURRENT_VERSION, deps.latestVersion ?? null)
    const lines = [plan.print]
    if (rest.includes("--apply")) {
      lines.push("print-only: upstream is the updater of record; --apply does not modify this installation")
      lines.push("cache note: clear stale cached plugin files after the upstream update completes, then restart the host")
    }
    return { code: 0, lines }
  }

  if (command === "account") {
    if (rest[0] !== undefined && rest[0] !== "status") return { code: 1, lines: [`unknown account subcommand: ${rest[0]}`, ...USAGE] }
    return { code: 0, lines: ["account: not signed in (signed-in: false)"] }
  }

  if (command === "sync") {
    if (hasSecretCliArg(rest)) return { code: 1, lines: [CLI_SECRET_REFUSAL] }
    const sub = rest[0]
    if (sub === "push" || sub === "pull") return runSyncTransfer(sub, rest.slice(1), deps, isTTY)
    if (sub === undefined || !(SYNC_SUBCOMMANDS as readonly string[]).includes(sub)) {
      return { code: 1, lines: [`unknown sync subcommand: ${sub ?? ""}`, ...USAGE] }
    }
    const ceremony = runSyncCeremony(sub as SyncSubcommand, rest.slice(1), {
      isTTY,
      syncStateDir: deps.syncStateDir,
      homeDir: deps.homeDir,
      readLine: deps.readLine,
    })
    if (sub === "status" && ceremony.code === 0) {
      const lastSync = readE2eeStatus(resolveSyncAgentDir(deps, new Map()))
      if (lastSync) {
        return {
          code: 0,
          lines: [
            ...ceremony.lines,
            `sync last-sync: ${lastSync.lastSyncAt} (${lastSync.direction}) path: ${lastSync.path} sha256: ${lastSync.sha256.slice(0, 16)}`,
          ],
        }
      }
    }
    return ceremony
  }

  if (command === "thread") {
    if (rest[0] !== "list") return { code: 1, lines: [`unknown thread subcommand: ${rest[0] ?? ""}`, ...USAGE] }
    return { code: 0, lines: ["upstream sessions via opencode session list"] }
  }

  return { code: 1, lines: [`unknown command: ${command}`, ...USAGE] }
}

if (import.meta.main) {
  void (async () => {
    const argv = process.argv.slice(2)
    const isTTY = process.stdin.isTTY ?? false
    const normalized = normalizeArgv(argv)
    const sub = normalized[1]
    const wantsPhrasePrompt =
      isTTY &&
      normalized[0] === "sync" &&
      sub !== undefined &&
      (PHRASE_PROMPT_SUBCOMMANDS as readonly string[]).includes(sub) &&
      !hasSecretCliArg(normalized.slice(1))
    if (wantsPhrasePrompt) {
      const rl = createInterface({ input: process.stdin, output: process.stderr })
      try {
        // The answer is discarded: the local ceremony does not need phrase content.
        await rl.question(SYNC_PHRASE_PROMPT)
      } catch {
        // Stdin closed before a line arrived; the ceremony does not need phrase content.
      } finally {
        rl.close()
      }
    }
    const result = runCli(argv, { isTTY })
    for (const line of result.lines) console.log(line)
    process.exit(result.code)
  })()
}

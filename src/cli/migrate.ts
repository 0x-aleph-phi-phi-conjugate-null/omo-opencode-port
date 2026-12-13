import {
  MIGRATE_EXIT,
  MIGRATE_KINDS,
  migrateProbeAvailability,
  migrate_plan,
  migrate_run,
  normalizeMigrateKind,
  type MigrateInboxPort,
  type MigrateKind,
  type MigrateLanePort,
  type MigratePlanInput,
  type MigratePlanStep,
  type MigrateProbeFn,
  type MigrateRunDeps,
  type MigrateRunInput,
  type MigrateRunResult,
} from "../features/dori-migrate.ts"
import { DoriSdkError } from "../kernel/dori-helpers.ts"

// `omo-port migrate` CLI half of session migrate (DORI-COMPAT-PLAN sections
// 2.4 session-migrate row, 3.6 W5c migrate half, 7 W5c exit). Mirrors the
// mesh.ts handler style: argv parsing into flags, a {code, lines} result
// (the CliResult shape from src/cli/main.ts), and injected deps with honest
// refusals when state or ports are absent. Unlike mesh.ts this handler is
// async because migrate_run and lane-port probes are async; the integrator
// branch in src/cli/main.ts must await it. Nothing is written to stdout here.
//
// Source kind resolution order: --from flag, then deps.resolveLaneKind, then
// "lane not found" (exit 3) because no lane store is wired yet. The
// integrator supplies resolveLaneKind from the lane registry when it lands.

/** Structural CliResult shape (code + lines), identical to src/cli/main.ts CliResult. */
export interface MigrateCliResult {
  code: number
  lines: string[]
}

export type MigrateLaneKindResolver = (
  laneKey: string,
) => Promise<unknown> | unknown

export interface MigrateCliDeps {
  /** Injected planner; defaults to migrate_plan from features/dori-migrate. */
  planMigrate?: (input: MigratePlanInput) => readonly MigratePlanStep[]
  /** Injected runner; defaults to migrate_run over the dep fields below. */
  runMigrate?: (input: MigrateRunInput) => Promise<MigrateRunResult>
  /** Lane presence/source-kind resolver. Return a kind string or a record with kind/from/backend. */
  resolveLaneKind?: MigrateLaneKindResolver
  /** Sync target availability probe forwarded into the planner. */
  targetAvailable?: MigrateProbeFn
  /** Static availability map forwarded into the planner. */
  availability?: Partial<Record<MigrateKind, boolean>>
  /** Lane port for the default runner and async dry-run probing. */
  lanePort?: MigrateLanePort
  inboxPort?: MigrateInboxPort
  journalDir?: string
  dataDir?: string
  inboxDir?: string
  now?: () => number
}

export const MIGRATE_USAGE: readonly string[] = [
  "usage: omo-port migrate [--dry-run] --lane <key> --to <herdr|hc|opencode> [--from <kind>]",
  "migrate: --dry-run prints the plan/skip/defer transcript and changes nothing; without it the migration runs and journals rollback steps",
]

const USAGE_HINT = `valid kinds: ${MIGRATE_KINDS.join(", ")}`

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "string" && err !== "") return err
  return String(err)
}

interface ParsedMigrateArgs {
  laneKey?: string
  to?: string
  from?: string
  dryRun: boolean
  positional: string[]
}

function parseMigrateArgs(args: readonly string[]): ParsedMigrateArgs {
  const parsed: ParsedMigrateArgs = { dryRun: false, positional: [] }
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] ?? ""
    if (!token.startsWith("--") || token === "--") {
      if (token !== "--") parsed.positional.push(token)
      continue
    }
    const body = token.slice(2)
    const eq = body.indexOf("=")
    const name = (eq >= 0 ? body.slice(0, eq) : body).toLowerCase()
    if (name === "dry-run" || name === "dry_run" || name === "dryrun") {
      parsed.dryRun = true
      continue
    }
    if (name === "lane" || name === "to" || name === "from") {
      let value = eq >= 0 ? body.slice(eq + 1) : undefined
      if (value === undefined || value === "") {
        const next = args[index + 1]
        if (next !== undefined && !next.startsWith("--")) {
          value = next
          index += 1
        }
      }
      if (value !== undefined && value !== "") {
        if (name === "lane") parsed.laneKey = value
        if (name === "to") parsed.to = value
        if (name === "from") parsed.from = value
      }
      continue
    }
    // Unknown flags are ignored for forward compatibility, except that a
    // following bare value is treated as positional noise by the caller.
  }
  return parsed
}

function kindFromResolved(raw: unknown): MigrateKind | undefined {
  if (typeof raw === "string") return normalizeMigrateKind(raw)
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>
    for (const key of ["kind", "from", "backend", "target"] as const) {
      const mapped = normalizeMigrateKind(record[key])
      if (mapped !== undefined) return mapped
    }
  }
  return undefined
}

function usageResult(lines: string[]): MigrateCliResult {
  return { code: MIGRATE_EXIT.usage, lines }
}

function planLine(step: MigratePlanStep): string {
  return `${step.action}: ${step.step} -> ${step.target}: ${step.reason}`
}

function defaultRunDeps(deps: MigrateCliDeps): MigrateRunDeps {
  return {
    lanePort: deps.lanePort ?? {},
    ...(deps.inboxPort !== undefined ? { inboxPort: deps.inboxPort } : {}),
    ...(deps.journalDir !== undefined ? { journalDir: deps.journalDir } : {}),
    ...(deps.dataDir !== undefined ? { dataDir: deps.dataDir } : {}),
    ...(deps.inboxDir !== undefined ? { inboxDir: deps.inboxDir } : {}),
    ...(deps.now !== undefined ? { now: deps.now } : {}),
  }
}

/**
 * Migrate subcommand dispatch for `omo-port migrate ...`.
 * argv is the args after `migrate` (a leading literal "migrate" token is
 * also accepted). Returns a CliResult-shaped {code, lines}; never writes to
 * stdout. Dry-run prints the plan transcript and exits 0. Missing lane/to
 * and invalid kinds exit 64 (MIGRATE_EXIT.usage).
 */
export async function runMigrateCli(argv: readonly string[], deps: MigrateCliDeps = {}): Promise<MigrateCliResult> {
  const args = argv[0] === "migrate" ? argv.slice(1) : [...argv]
  const parsed = parseMigrateArgs(args)

  if (parsed.positional.length > 0) {
    return usageResult([`migrate: unexpected argument: ${parsed.positional[0]}`, ...MIGRATE_USAGE])
  }
  if (parsed.laneKey === undefined || parsed.laneKey.trim() === "") {
    return usageResult(["migrate: --lane <key> is required", ...MIGRATE_USAGE])
  }
  if (parsed.to === undefined || parsed.to.trim() === "") {
    return usageResult(["migrate: --to <kind> is required", ...MIGRATE_USAGE])
  }
  const laneKey = parsed.laneKey.trim()
  const to = normalizeMigrateKind(parsed.to)
  if (to === undefined) {
    return usageResult([`migrate: invalid --to kind: ${parsed.to} (${USAGE_HINT})`, ...MIGRATE_USAGE])
  }
  let from: MigrateKind | undefined
  if (parsed.from !== undefined && parsed.from.trim() !== "") {
    from = normalizeMigrateKind(parsed.from)
    if (from === undefined) {
      return usageResult([`migrate: invalid --from kind: ${parsed.from} (${USAGE_HINT})`, ...MIGRATE_USAGE])
    }
  }

  if (from === undefined) {
    if (deps.resolveLaneKind !== undefined) {
      let resolved: unknown
      try {
        resolved = await deps.resolveLaneKind(laneKey)
      } catch (err) {
        return {
          code: MIGRATE_EXIT.rollbackNeeded,
          lines: [`migrate: lane "${laneKey}" lookup failed: ${errorText(err)}`],
        }
      }
      from = kindFromResolved(resolved)
      if (from === undefined) {
        return {
          code: MIGRATE_EXIT.rollbackNeeded,
          lines: [
            `migrate: lane not found: "${laneKey}" has no known source kind; no lane state is registered for it`,
            `migrate: hint: start the lane first or pass --from <kind> (${USAGE_HINT})`,
          ],
        }
      }
    } else {
      return {
        code: MIGRATE_EXIT.rollbackNeeded,
        lines: [
          `migrate: lane not found: "${laneKey}" has no known source kind; no lane state is registered for it`,
          `migrate: hint: start the lane first or pass --from <kind> (${USAGE_HINT})`,
        ],
      }
    }
  }

  const planInput: MigratePlanInput = {
    laneKey,
    from,
    to,
    ...(deps.targetAvailable !== undefined ? { probe: deps.targetAvailable } : {}),
    ...(deps.availability !== undefined ? { availability: deps.availability } : {}),
  }

  if (parsed.dryRun) {
    // When no sync probe/map was injected but a lane port exists, probe the
    // target asynchronously so the transcript can show an honest defer.
    if (deps.targetAvailable === undefined && deps.availability === undefined && deps.lanePort?.probe !== undefined) {
      try {
        const raw: unknown = await deps.lanePort.probe({ laneKey, kind: to })
        const availability = migrateProbeAvailability(raw, to)
        if (!availability.available) {
          planInput.availability = { [to]: false }
          planInput.probe = () => ({ available: false, reason: availability.reason })
        }
      } catch (err) {
        planInput.availability = { [to]: false }
        planInput.probe = () => ({ available: false, reason: errorText(err) })
      }
    }
    let steps: readonly MigratePlanStep[]
    try {
      const planFn = deps.planMigrate ?? migrate_plan
      steps = planFn(planInput)
    } catch (err) {
      if (err instanceof DoriSdkError && err.kind === "usage") {
        return usageResult([`migrate: ${err.message}`, err.hint, ...MIGRATE_USAGE])
      }
      return {
        code: MIGRATE_EXIT.rollbackNeeded,
        lines: [`migrate: plan failed for lane "${laneKey}": ${errorText(err)}`],
      }
    }
    return {
      code: MIGRATE_EXIT.ok,
      lines: [
        `migrate plan: lane ${laneKey} ${from} -> ${to} (dry-run)`,
        ...steps.map((step) => planLine(step)),
      ],
    }
  }

  if (deps.runMigrate === undefined && deps.lanePort === undefined) {
    return {
      code: MIGRATE_EXIT.rollbackNeeded,
      lines: [
        `migrate: backend unavailable: no lane port configured for lane "${laneKey}" (${from} -> ${to}); nothing was migrated`,
        "migrate: hint: wire a lane-runtime session port (integrator) or pass --dry-run for a plan transcript",
      ],
    }
  }

  let result: MigrateRunResult
  try {
    const runInput: MigrateRunInput = {
      ...planInput,
      // The async lane-port probe inside migrate_run decides deferral; the
      // sync planner probe only seeds the journaled plan.
    }
    result = deps.runMigrate !== undefined ? await deps.runMigrate(runInput) : await migrate_run(defaultRunDeps(deps), runInput)
  } catch (err) {
    if (err instanceof DoriSdkError && err.kind === "usage") {
      return usageResult([`migrate: ${err.message}`, err.hint, ...MIGRATE_USAGE])
    }
    return {
      code: MIGRATE_EXIT.rollbackNeeded,
      lines: [`migrate: run failed for lane "${laneKey}": ${errorText(err)}`],
    }
  }

  const lines: string[] = [`migrate: lane ${laneKey} ${from} -> ${to}`]
  for (const outcome of result.stepOutcomes) {
    if (outcome.status === "done") {
      lines.push(`done: ${outcome.step}`)
    } else if (outcome.status === "skipped") {
      lines.push(`skip: ${outcome.step}: ${outcome.reason ?? "skipped"}`)
    } else {
      lines.push(`defer: ${outcome.step}: ${outcome.reason ?? "deferred"}`)
    }
  }
  if (result.status === "done") {
    lines.push(`migrate: done lane ${laneKey} now on ${to}`)
  } else if (result.status === "skipped") {
    lines.push(`migrate: skipped lane ${laneKey} already on ${to}`)
  } else if (result.status === "deferred") {
    lines.push(`migrate: deferred lane ${laneKey}; target ${to} unavailable, nothing was migrated`)
  } else if (result.status === "failed") {
    lines.push(`migrate failed at step ${result.failedStep ?? "unknown"}: ${result.error ?? "migration failed"}`)
    lines.push(
      `rollback needed: run rollback for lane ${laneKey} to undo ${result.completedSteps.length} completed step(s) (journal: ${result.journalPath})`,
    )
  } else {
    lines.push(`migrate: ${result.error ?? "usage error"}`)
  }
  return { code: result.exitCode, lines }
}

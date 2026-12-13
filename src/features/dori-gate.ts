// dori-gate (DORI-COMPAT-PLAN 2.2 dori-gate row, 2.3 isolation/openclaw
// rows, 2.4 pr-gate row, 3.4 W3a, 5 K2, 6 R10, 7 W3a exit): the review and
// merge gate plus the Done-signal claim verbs. Pure verdict, contract, and
// receipt logic lives in dori-gate-core.ts; this feature supplies the live
// ports (gh/git argv runners, reviewer port, Done-signal ports) and the
// tools that consume them.
//
// The gate fails closed. No gh, no reviewer, unreadable Actions data, a
// missing or stale receipt, and empty or failing checks all refuse. A
// terminal receipt is written only on a PASS verdict with checks gathered
// at review time, and receipts are cleared before each review so an old
// pass can never cover a new head.
//
// Lane-registry requirement, per tool:
// - lane_merge needs no lane and never refuses for the registry.
// - lane_review and lane_verify_pr need a lane only when laneKey is given.
// - lane_claim_done and lane_object_done always need the lane named by key.
// Lane resolution prefers the "lane-registry" service from dori-lanes and
// falls back to the direct lane store under <dataDir>/dori. When the
// service is absent and the store has no such lane, the refusal names the
// missing lane-registry service instead of pretending the lane is absent.
//
// External commands run only as argv arrays through the injected runners
// (default: spawnSync with an argv array). The reviewer port is injected
// or probed softly from services ("dori-gate.reviewer", then a review
// method on the "isolation" service); with no reviewer port the review
// refuses honestly and writes no receipt.

import { spawnSync } from "node:child_process"
import { existsSync, rmSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import type { V1ToolDefinition } from "../kernel/host-types.ts"
import { atomicWriteJson, DoriSdkError, readJsonSafe } from "../kernel/dori-helpers.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import {
  makeReceipt,
  parseDoneContract,
  receiptMatchesHead,
  receiptPathFor,
  scanVerdict,
  verifyDoneSignals,
  type DoneContractProblem,
  type DoneSignal,
  type DoneSignalPorts,
  type GateReceipt,
  type ReceiptCheck,
} from "./dori-gate-core.ts"
import { getLane, updateLaneStatus, validateLaneKey } from "./dori-lane-store.ts"

export const DORI_GATE_TOOLS = ["lane_review", "lane_merge", "lane_verify_pr", "lane_claim_done", "lane_object_done"] as const
export const LANE_REGISTRY_SERVICE_KEY = "lane-registry"
export const DONE_VERIFIER_SERVICE_KEY = "dori-gate.done-verifier"
export const MERGE_GATE_SERVICE_KEY = "merge-gate"
export const REVIEWER_SERVICE_KEY = "dori-gate.reviewer"
export const ISOLATION_SERVICE_KEY = "isolation"
export const CLAIM_SETTLER_DELAY_MS = 5 * 60_000
export const MERGE_OK_RESULT = "MERGE_OK"
export const MERGE_REFUSED_RESULT = "MERGE_REFUSED"
export const GH_PR_VIEW_FIELDS = "headRefOid,headRefName,baseRefName,state"
export const GH_CHECKS_FIELDS = "name,state,conclusion,bucket,workflow"
export const GH_RUN_LIST_FIELDS = "databaseId,status,conclusion,workflowName,event,headSha"

export interface ArgvRunResult {
  status: number
  stdout: string
  stderr?: string
}

// Runners receive argv WITHOUT the binary name: ghRunner(["pr", "view", ...])
// runs `gh pr view ...`; gitRunner(["diff", ...], { cwd }) runs `git diff ...`.
export type ArgvRunner = (argv: string[], opts?: { cwd?: string }) => ArgvRunResult | Promise<ArgvRunResult>
export type GhRunner = ArgvRunner
export type GitRunner = ArgvRunner

export interface ReviewRequest {
  pr: string
  headSha: string
  laneKey?: string
  goal?: string
  prompt: string
  diffSummary?: string
}

export interface ReviewReply {
  text: string
}

export type ReviewerPortFn = (request: ReviewRequest) => ReviewReply | string | Promise<ReviewReply | string>

export interface ReviewerPortObject {
  review: ReviewerPortFn
}

export type ReviewerPort = ReviewerPortFn | ReviewerPortObject

export type FetchFn = (url: string) => Promise<{ ok: boolean; status: number }>

export interface DoriGateDeps {
  ghRunner?: GhRunner
  gitRunner?: GitRunner
  reviewerPort?: ReviewerPort
  ports?: DoneSignalPorts
  now?: () => number
  fetchFn?: FetchFn
  cwd?: string
}

export interface GateClaimRecord {
  key: string
  claimedAt: number
  evidence: string[]
  laneStatus: string
  source: "claim_done" | "object_done"
  settlerDueAt: number
}

export interface DoneVerifierInput {
  key?: string
  doneContract?: string
  lane?: Record<string, unknown>
}

export interface DoneVerifierResult {
  ok: boolean
  verified: boolean
  results: { signal: DoneSignal; ok: boolean; reason?: string }[]
  problems: DoneContractProblem[]
  error?: string
}

type AnyFn = (this: unknown, ...args: unknown[]) => unknown

interface NormalizedRun {
  status: number
  stdout: string
  stderr: string
  thrown: boolean
}

interface LiveCheck extends ReceiptCheck {
  passed: boolean
}

interface LiveRun {
  name: string
  id: string
  status: string
  conclusion: string
  event: string
  headSha: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object"
}

function getFn(obj: unknown, names: readonly string[]): AnyFn | undefined {
  if (!isObjectLike(obj)) return undefined
  for (const name of names) {
    const value = (obj as Record<string, unknown>)[name]
    if (typeof value === "function") return value as unknown as AnyFn
  }
  return undefined
}

function errorText(err: unknown): string {
  if (err instanceof Error && err.message !== "") return err.message
  if (typeof err === "string" && err !== "") return err
  return String(err)
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}...`
}

function strArg(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === "string" && value.trim() !== "") return value.trim()
  }
  return undefined
}

function prArg(args: Record<string, unknown>): string | undefined {
  const raw = args["pr"]
  if (typeof raw === "number" && Number.isFinite(raw) && Number.isInteger(raw)) return String(raw)
  if (typeof raw === "string" && raw.trim() !== "") return raw.trim()
  return undefined
}

function refusal(fields: Record<string, unknown>): Record<string, unknown> {
  return { ok: false, ...fields }
}

function mergeRefusal(fields: Record<string, unknown>): Record<string, unknown> {
  return { ok: false, result: MERGE_REFUSED_RESULT, ...fields }
}

function fromError(err: unknown, extra?: Record<string, unknown>): Record<string, unknown> {
  if (err instanceof DoriSdkError) {
    return refusal({
      error: err.message,
      kind: err.kind,
      code: err.code,
      hint: err.hint,
      retryable: err.retryable,
      ...(extra ?? {}),
    })
  }
  return refusal({
    error: errorText(err),
    kind: "wrong_state",
    code: "gate_error",
    hint: "Check gh, git, and the gate arguments, then retry.",
    retryable: false,
    ...(extra ?? {}),
  })
}

function defaultGhRunner(argv: string[]): ArgvRunResult {
  try {
    const res = spawnSync("gh", argv, { encoding: "utf8" })
    if (res.error !== undefined) return { status: 1, stdout: "", stderr: res.error.message }
    return {
      status: res.status ?? 1,
      stdout: typeof res.stdout === "string" ? res.stdout : "",
      stderr: typeof res.stderr === "string" ? res.stderr : undefined,
    }
  } catch (err) {
    return { status: 1, stdout: "", stderr: errorText(err) }
  }
}

function defaultGitRunner(argv: string[], opts?: { cwd?: string }): ArgvRunResult {
  try {
    const res = spawnSync("git", argv, { cwd: opts?.cwd, encoding: "utf8" })
    if (res.error !== undefined) return { status: 1, stdout: "", stderr: res.error.message }
    return {
      status: res.status ?? 1,
      stdout: typeof res.stdout === "string" ? res.stdout : "",
      stderr: typeof res.stderr === "string" ? res.stderr : undefined,
    }
  } catch (err) {
    return { status: 1, stdout: "", stderr: errorText(err) }
  }
}

function normalizeRun(raw: unknown): NormalizedRun {
  if (typeof raw === "string") return { status: 0, stdout: raw, stderr: "", thrown: false }
  if (!isRecord(raw)) return { status: 1, stdout: "", stderr: "runner returned a malformed result", thrown: false }
  const statusValue = raw["status"] ?? raw["exitCode"]
  const stdoutValue = raw["stdout"] ?? raw["output"] ?? ""
  const stderrValue = raw["stderr"] ?? raw["error"] ?? ""
  return {
    status: typeof statusValue === "number" && Number.isFinite(statusValue) ? statusValue : 1,
    stdout: typeof stdoutValue === "string" ? stdoutValue : "",
    stderr: typeof stderrValue === "string" ? stderrValue : "",
    thrown: false,
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/** Test-file heuristic for lane_verify_pr: a `.test.`/`.spec.` infix or suffix, or a test/tests/spec/specs/__tests__ path segment. */
export function isTestFilePath(path: string): boolean {
  const normalized = path.replaceAll("\\", "/")
  if (/\.(?:test|spec)\./.test(normalized)) return true
  if (/\.(?:test|spec)$/.test(normalized)) return true
  return /(?:^|\/)(?:tests?|specs?|__tests__)(?:\/|$)/.test(normalized)
}

function normalizeCheckState(entry: Record<string, unknown>): string {
  const bucket = typeof entry["bucket"] === "string" ? entry["bucket"].trim().toLowerCase() : ""
  if (bucket === "pass" || bucket === "passed" || bucket === "success") return "pass"
  if (bucket === "fail" || bucket === "failed" || bucket === "failure") return "fail"
  if (bucket === "pending" || bucket === "queued" || bucket === "in_progress") return "pending"
  if (bucket === "skipping" || bucket === "skipped") return "skipping"
  if (bucket === "cancel" || bucket === "cancelled" || bucket === "canceled") return "cancel"
  if (bucket !== "") return bucket
  const raw = typeof entry["conclusion"] === "string" && entry["conclusion"].trim() !== ""
    ? entry["conclusion"].trim().toUpperCase()
    : typeof entry["state"] === "string"
      ? entry["state"].trim().toUpperCase()
      : ""
  if (raw === "SUCCESS" || raw === "PASS" || raw === "PASSED" || raw === "NEUTRAL") return "pass"
  if (raw === "FAILURE" || raw === "FAIL" || raw === "FAILED" || raw === "ERROR" || raw === "TIMED_OUT") return "fail"
  if (raw === "PENDING" || raw === "QUEUED" || raw === "IN_PROGRESS" || raw === "WAITING" || raw === "REQUESTED") return "pending"
  if (raw === "SKIPPED") return "skipping"
  if (raw === "CANCELLED" || raw === "CANCELED") return "cancel"
  return raw === "" ? "unknown" : raw.toLowerCase()
}

function reviewPrompt(request: { pr: string; headSha: string; laneKey?: string; goal?: string }): string {
  const lines = [
    `You are the reviewer for pull request ${request.pr} at exact head ${request.headSha}.`,
    "Inspect the diff and the changed files at that head. Judge correctness, test coverage for the change, and regressions.",
    ...(request.laneKey !== undefined ? [`Lane: ${request.laneKey}`] : []),
    ...(request.goal !== undefined ? [`Goal: ${request.goal}`] : []),
    "Write a short review, then finish with exactly one verdict line.",
    "The verdict line must start at column zero with no leading whitespace and no list marker:",
    "VERDICT: PASS",
    "or",
    "VERDICT: BLOCKED",
    "Use BLOCKED when anything must change before merge. Emit the verdict line once only, as the last verdict in your reply.",
  ]
  return lines.join("\n")
}

export function createDoriGateFeature(deps: DoriGateDeps = {}): MicroFeature {
  const nowOf = (): number => (deps.now ?? Date.now)()
  const ghRunnerOf = (): GhRunner => deps.ghRunner ?? defaultGhRunner
  const gitRunnerOf = (): GitRunner => deps.gitRunner ?? defaultGitRunner
  const fetchOf = (): FetchFn =>
    deps.fetchFn ??
    (async (url: string) => {
      const res = await fetch(url)
      return { ok: res.ok, status: res.status }
    })

  return defineFeature({
    name: "dori-gate",
    apiVersion: 1,
    provides: ["merge-gate", "done-verifier"],
    requires: ["lane-registry"],
    claims: {
      tools: [...DORI_GATE_TOOLS],
    },
    init(ctx: FeatureContext) {
      const dataDir = ctx.paths?.dataDir ?? ""
      const storeDir = join(dataDir, "dori")
      const cwdOf = (): string => deps.cwd ?? ctx.paths?.projectDir ?? ctx.location?.directory ?? process.cwd()
      const serviceOf = (key: string): unknown => ctx.services?.get(key)

      let ghProbeCache: Promise<{ ok: boolean; error?: string }> | undefined
      const probeGh = (): Promise<{ ok: boolean; error?: string }> => {
        ghProbeCache ??= (async () => {
          const run = await runArgv(ghRunnerOf(), ["--version"], cwdOf())
          if (run.thrown) return { ok: false, error: run.stderr }
          if (run.status !== 0) {
            return { ok: false, error: run.stderr.trim() !== "" ? run.stderr.trim() : `gh --version exited with status ${run.status}` }
          }
          return { ok: true }
        })()
        return ghProbeCache
      }

      const ghUnavailable = (probe: { error?: string }): Record<string, unknown> =>
        refusal({
          error: `gh is unavailable${probe.error !== undefined ? `: ${probe.error}` : ""}`,
          kind: "wrong_state",
          code: "gh_unavailable",
          hint: "Install the GitHub CLI (gh) and confirm gh --version succeeds, then retry.",
          retryable: false,
        })

      async function runArgv(runner: ArgvRunner, argv: string[], cwd: string): Promise<NormalizedRun> {
        try {
          return normalizeRun(await runner([...argv], { cwd }))
        } catch (err) {
          return { status: 1, stdout: "", stderr: errorText(err), thrown: true }
        }
      }

      const runGh = (argv: string[]): Promise<NormalizedRun> => runArgv(ghRunnerOf(), argv, cwdOf())
      const runGit = (argv: string[]): Promise<NormalizedRun> => runArgv(gitRunnerOf(), argv, cwdOf())

      // --- Done-signal ports ---------------------------------------------------

      const defaultCommandRun = async (argv: string[]): Promise<{ exitCode: number }> => {
        if (argv.length === 0) return { exitCode: 1 }
        const binary = argv[0] ?? ""
        if (binary === "git" && deps.gitRunner !== undefined) {
          const run = await runArgv(deps.gitRunner, argv.slice(1), cwdOf())
          return { exitCode: run.status }
        }
        try {
          const res = spawnSync(binary, argv.slice(1), { cwd: cwdOf(), encoding: "utf8" })
          if (res.error !== undefined) return { exitCode: 1 }
          return { exitCode: res.status ?? 1 }
        } catch {
          return { exitCode: 1 }
        }
      }

      const ghPrState = async (id: string): Promise<{ state: string }> => {
        const run = await runGh(["pr", "view", id, "--json", "state"])
        if (run.thrown || run.status !== 0) {
          throw new Error(run.stderr.trim() !== "" ? run.stderr.trim() : `gh pr view ${id} failed with status ${run.status}`)
        }
        const parsed = parseJson(run.stdout)
        if (!isRecord(parsed) || typeof parsed["state"] !== "string" || parsed["state"].trim() === "") {
          throw new Error(`gh pr view ${id} returned no state`)
        }
        return { state: parsed["state"].trim().toLowerCase() }
      }

      const effectivePorts = (): DoneSignalPorts => {
        const extra = deps.ports ?? {}
        return {
          prState: extra.prState ?? ghPrState,
          commandRun: extra.commandRun ?? defaultCommandRun,
          fileExists:
            extra.fileExists ??
            ((path: string) => existsSync(isAbsolute(path) ? path : join(cwdOf(), path))),
          urlFetch:
            extra.urlFetch ??
            (async (url: string) => {
              const res = await fetchOf()(url)
              return { ok: res.ok, status: res.status }
            }),
        }
      }

      const verifyContract = async (doneContract: string): Promise<DoneVerifierResult> => {
        const parsed = parseDoneContract(doneContract)
        if (parsed.problems.length > 0) {
          return { ok: false, verified: false, results: [], problems: parsed.problems, error: "done contract has malformed Done lines" }
        }
        if (parsed.signals.length === 0) {
          return { ok: false, verified: false, results: [], problems: [], error: "done contract has no Done signals" }
        }
        const verified = await verifyDoneSignals(parsed.signals, effectivePorts())
        return { ok: verified.ok, verified: verified.ok, results: verified.results, problems: [] }
      }

      const doneVerify = async (input: DoneVerifierInput): Promise<DoneVerifierResult> => {
        const lane = isRecord(input.lane) ? input.lane : undefined
        const fromLane = lane !== undefined && typeof lane["doneContract"] === "string" ? (lane["doneContract"] as string) : ""
        const contract = typeof input.doneContract === "string" && input.doneContract.trim() !== "" ? input.doneContract : fromLane
        if (contract.trim() === "") {
          return { ok: false, verified: false, results: [], problems: [], error: "no done contract supplied for verification" }
        }
        return verifyContract(contract)
      }

      if (ctx.services !== undefined && typeof ctx.services.set === "function") {
        ctx.services.set(DONE_VERIFIER_SERVICE_KEY, { verify: doneVerify })
      }

      // --- lane resolution -------------------------------------------------------

      type LaneResolution =
        | { kind: "found"; lane: Record<string, unknown>; source: "service" | "store" }
        | { kind: "not_found" }
        | { kind: "missing_registry" }
        | { kind: "lookup_failed"; error: string }

      const resolveLane = async (key: string): Promise<LaneResolution> => {
        const service = serviceOf(LANE_REGISTRY_SERVICE_KEY)
        const getLaneFn = getFn(service, ["getLane", "get", "readLane"])
        if (getLaneFn !== undefined) {
          try {
            const raw: unknown = await getLaneFn.call(service, key)
            if (isRecord(raw) && typeof raw["key"] === "string") return { kind: "found", lane: raw, source: "service" }
            return { kind: "not_found" }
          } catch (err) {
            return { kind: "lookup_failed", error: errorText(err) }
          }
        }
        if (typeof service === "function") {
          try {
            const raw: unknown = await (service as (input: unknown) => Promise<unknown>)(key)
            if (isRecord(raw) && typeof raw["key"] === "string") return { kind: "found", lane: raw, source: "service" }
            return { kind: "not_found" }
          } catch (err) {
            return { kind: "lookup_failed", error: errorText(err) }
          }
        }
        let stored: Record<string, unknown> | undefined
        try {
          const lane = getLane(storeDir, key)
          stored = lane !== undefined ? { ...(lane as unknown as Record<string, unknown>) } : undefined
        } catch {
          stored = undefined
        }
        if (stored !== undefined) return { kind: "found", lane: stored, source: "store" }
        return { kind: "missing_registry" }
      }

      const laneResolutionRefusal = (resolution: Exclude<LaneResolution, { kind: "found" }>, key: string): Record<string, unknown> => {
        if (resolution.kind === "lookup_failed") {
          return refusal({
            error: `lane lookup failed for "${key}": ${resolution.error}`,
            kind: "wrong_state",
            code: "lane_lookup_failed",
            hint: "Check the lane-registry service, then retry.",
            retryable: false,
            key,
          })
        }
        if (resolution.kind === "missing_registry") {
          return refusal({
            error: `lane-registry service is missing and no lane "${key}" exists in the direct lane store`,
            kind: "not_found",
            code: "lane_registry_missing",
            hint: 'Register the lane-registry service (dori-lanes) or create the lane first with lane_start.',
            retryable: false,
            key,
          })
        }
        return refusal({
          error: `lane not found: ${key}`,
          kind: "not_found",
          code: "lane_not_found",
          hint: "Create the lane first with lane_start, or check the lane key.",
          retryable: false,
          key,
        })
      }

      const validateKeyArg = (args: Record<string, unknown>): { key: string } | { refusal: Record<string, unknown> } => {
        const rawKey = strArg(args, "key")
        try {
          return { key: validateLaneKey(rawKey ?? args["key"]) }
        } catch (err) {
          if (err instanceof DoriSdkError) {
            return {
              refusal: refusal({
                error: err.message,
                kind: err.kind,
                code: "invalid_lane_key",
                hint: err.hint,
                retryable: false,
              }),
            }
          }
          return { refusal: fromError(err) }
        }
      }

      // --- gh reads --------------------------------------------------------------

      interface PrView {
        headSha: string
        branch: string
        baseRefName: string
        state: string
      }

      const ghPrView = async (pr: string): Promise<{ ok: true; view: PrView } | { ok: false; error: string }> => {
        const run = await runGh(["pr", "view", pr, "--json", GH_PR_VIEW_FIELDS])
        if (run.thrown || run.status !== 0) {
          return { ok: false, error: run.stderr.trim() !== "" ? run.stderr.trim() : `gh pr view ${pr} failed with status ${run.status}` }
        }
        const parsed = parseJson(run.stdout)
        if (!isRecord(parsed)) return { ok: false, error: `gh pr view ${pr} returned unparseable output` }
        const headSha = typeof parsed["headRefOid"] === "string" ? parsed["headRefOid"].trim() : ""
        if (headSha === "") return { ok: false, error: `gh pr view ${pr} returned no headRefOid` }
        return {
          ok: true,
          view: {
            headSha,
            branch: typeof parsed["headRefName"] === "string" ? parsed["headRefName"].trim() : "",
            baseRefName: typeof parsed["baseRefName"] === "string" ? parsed["baseRefName"].trim() : "",
            state: typeof parsed["state"] === "string" ? parsed["state"].trim() : "",
          },
        }
      }

      const gatherChecks = async (pr: string): Promise<{ ok: true; checks: LiveCheck[] } | { ok: false; error: string }> => {
        const run = await runGh(["pr", "checks", pr, "--json", GH_CHECKS_FIELDS])
        const text = run.stdout.trim()
        if (text === "") {
          return { ok: false, error: run.stderr.trim() !== "" ? run.stderr.trim() : `gh pr checks ${pr} returned no output (status ${run.status})` }
        }
        const parsed = parseJson(text)
        if (!Array.isArray(parsed)) return { ok: false, error: `gh pr checks ${pr} returned unparseable output` }
        const checks: LiveCheck[] = []
        for (const entry of parsed) {
          if (!isRecord(entry)) continue
          const nameValue = typeof entry["name"] === "string" && entry["name"].trim() !== ""
            ? entry["name"].trim()
            : typeof entry["workflow"] === "string" && entry["workflow"].trim() !== ""
              ? entry["workflow"].trim()
              : "unknown-check"
          const state = normalizeCheckState(entry)
          checks.push({ name: nameValue, state, passed: state === "pass" })
        }
        return { ok: true, checks }
      }

      const gatherRuns = async (
        branch: string,
        headSha: string,
      ): Promise<{ ok: true; runs: LiveRun[] } | { ok: false; error: string }> => {
        const run = await runGh(["run", "list", "--branch", branch, "--json", GH_RUN_LIST_FIELDS, "--limit", "20"])
        if (run.thrown || run.status !== 0) {
          return { ok: false, error: run.stderr.trim() !== "" ? run.stderr.trim() : `gh run list failed with status ${run.status}` }
        }
        const parsed = parseJson(run.stdout.trim())
        if (!Array.isArray(parsed)) return { ok: false, error: "gh run list returned unparseable output" }
        const runs: LiveRun[] = []
        for (const entry of parsed) {
          if (!isRecord(entry)) continue
          const event = typeof entry["event"] === "string" ? entry["event"].trim() : ""
          if (event !== "" && event !== "pull_request") continue
          const runHead = typeof entry["headSha"] === "string" ? entry["headSha"].trim() : ""
          if (runHead !== "" && runHead !== headSha) continue
          runs.push({
            name:
              typeof entry["workflowName"] === "string" && entry["workflowName"].trim() !== ""
                ? entry["workflowName"].trim()
                : typeof entry["name"] === "string" && entry["name"].trim() !== ""
                  ? entry["name"].trim()
                  : "unknown-workflow",
            id: typeof entry["databaseId"] === "number" ? String(entry["databaseId"]) : typeof entry["databaseId"] === "string" ? entry["databaseId"] : "",
            status: typeof entry["status"] === "string" ? entry["status"].trim().toLowerCase() : "",
            conclusion: typeof entry["conclusion"] === "string" ? entry["conclusion"].trim().toLowerCase() : "",
            event,
            headSha: runHead,
          })
        }
        return { ok: true, runs }
      }

      // --- claims ------------------------------------------------------------------

      const tryUpdateLaneStatus = async (key: string): Promise<boolean> => {
        const service = serviceOf(LANE_REGISTRY_SERVICE_KEY)
        const setter = getFn(service, ["updateLaneStatus", "setStatus", "updateStatus", "setLaneStatus"])
        if (setter !== undefined) {
          try {
            await setter.call(service, key, "done-claimed")
            return true
          } catch {
            // fall through to the direct store
          }
        }
        const updateFn = getFn(service, ["updateLane"])
        if (updateFn !== undefined) {
          try {
            await updateFn.call(service, key, { status: "done-claimed" })
            return true
          } catch {
            // fall through to the direct store
          }
        }
        try {
          if (getLane(storeDir, key) === undefined) return false
          updateLaneStatus(storeDir, key, "done-claimed", { now: nowOf() })
          return true
        } catch {
          return false
        }
      }

      const writeClaim = async (input: {
        key: string
        evidence: string[]
        source: "claim_done" | "object_done"
        laneStatusBefore: string
      }): Promise<{ ok: true; claim: GateClaimRecord; claimPath: string; laneStatusUpdated: boolean } | { ok: false; error: string }> => {
        const claimedAt = nowOf()
        const laneStatusUpdated = await tryUpdateLaneStatus(input.key)
        const claim: GateClaimRecord = {
          key: input.key,
          claimedAt,
          evidence: input.evidence,
          laneStatus: laneStatusUpdated ? "done-claimed" : input.laneStatusBefore,
          source: input.source,
          settlerDueAt: claimedAt + CLAIM_SETTLER_DELAY_MS,
        }
        const claimPath = join(dataDir, "dori", "claims", `${input.key}.json`)
        try {
          atomicWriteJson(claimPath, claim)
        } catch (err) {
          return { ok: false, error: errorText(err) }
        }
        return { ok: true, claim, claimPath, laneStatusUpdated }
      }

      const laneStatusOf = (lane: Record<string, unknown>): string =>
        typeof lane["status"] === "string" && lane["status"].trim() !== "" ? lane["status"].trim() : "unknown"

      const evidenceArg = (args: Record<string, unknown>): string[] => {
        const raw = args["evidence"]
        if (typeof raw === "string" && raw.trim() !== "") return [raw.trim()]
        if (Array.isArray(raw)) {
          return raw.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "").map((entry) => entry.trim())
        }
        return []
      }

      // --- reviewer resolution -------------------------------------------------------

      interface ResolvedReviewer {
        source: "deps" | "service" | "isolation"
        call: (request: ReviewRequest) => Promise<unknown>
      }

      const resolveReviewer = (): ResolvedReviewer | undefined => {
        const fromPort = (port: unknown, source: ResolvedReviewer["source"]): ResolvedReviewer | undefined => {
          if (typeof port === "function") {
            const fn = port as ReviewerPortFn
            return { source, call: async (request) => fn(request) }
          }
          const reviewFn = getFn(port, ["review", "runReview", "spawnReview"])
          if (reviewFn !== undefined) {
            return { source, call: async (request) => reviewFn.call(port, request) }
          }
          return undefined
        }
        if (deps.reviewerPort !== undefined) {
          const resolved = fromPort(deps.reviewerPort, "deps")
          if (resolved !== undefined) return resolved
        }
        const servicePort = fromPort(serviceOf(REVIEWER_SERVICE_KEY), "service")
        if (servicePort !== undefined) return servicePort
        const isolationPort = fromPort(serviceOf(ISOLATION_SERVICE_KEY), "isolation")
        if (isolationPort !== undefined) return isolationPort
        return undefined
      }

      const replyText = (raw: unknown): string | undefined => {
        if (typeof raw === "string") return raw
        if (!isRecord(raw)) return undefined
        if (raw["ok"] === false) return undefined
        for (const key of ["text", "stdout", "output", "reply"]) {
          const value = raw[key]
          if (typeof value === "string") return value
        }
        return undefined
      }

      // --- lane_review ---------------------------------------------------------------

      const laneReview = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const pr = prArg(args)
        if (pr === undefined) {
          return refusal({
            error: "pr is required",
            kind: "usage",
            code: "invalid_pr",
            hint: "Pass pr as the pull request number or id.",
            retryable: false,
          })
        }
        const probe = await probeGh()
        if (!probe.ok) return { ...ghUnavailable(probe), pr }

        const laneKey = strArg(args, "laneKey", "lane_key")
        if (laneKey !== undefined) {
          let validatedKey: string
          try {
            validatedKey = validateLaneKey(laneKey)
          } catch (err) {
            return { ...fromError(err, { pr }), code: "invalid_lane_key" }
          }
          const resolution = await resolveLane(validatedKey)
          if (resolution.kind !== "found") return { ...laneResolutionRefusal(resolution, validatedKey), pr }
        }

        let headSha = strArg(args, "headSha", "head_sha")
        if (headSha === undefined) {
          const view = await ghPrView(pr)
          if (!view.ok) {
            return refusal({
              error: `cannot resolve live head for pr ${pr}: ${view.error}`,
              kind: "wrong_state",
              code: "head_lookup_failed",
              hint: "Pass headSha explicitly, or fix gh access to the pull request, then retry.",
              retryable: false,
              pr,
            })
          }
          headSha = view.view.headSha
        }

        let path: string
        try {
          path = receiptPathFor(dataDir, pr, headSha)
        } catch (err) {
          return { ...fromError(err, { pr, headSha }), code: "invalid_head_sha" }
        }

        let priorReceiptExisted = false
        try {
          priorReceiptExisted = existsSync(path)
          rmSync(path, { force: true })
        } catch (err) {
          return refusal({
            error: `cannot clear prior receipt at ${path}: ${errorText(err)}`,
            kind: "wrong_state",
            code: "receipt_clear_failed",
            hint: "Check the data directory is writable, then retry the review.",
            retryable: false,
            pr,
            headSha,
          })
        }
        const cleared = true

        const goal = strArg(args, "goal")
        const reviewer = resolveReviewer()
        if (reviewer === undefined) {
          return refusal({
            error: "reviewer unavailable: no reviewer port is injected and no review service is registered; the gate stays closed and no receipt was written",
            kind: "wrong_state",
            code: "reviewer_unavailable",
            hint: "Inject a reviewer port (or register a review service) so lane_review can run a real review.",
            retryable: false,
            pr,
            headSha,
            cleared,
            priorReceiptExisted,
            receiptWritten: false,
          })
        }

        const request: ReviewRequest = {
          pr,
          headSha,
          ...(laneKey !== undefined ? { laneKey } : {}),
          ...(goal !== undefined ? { goal } : {}),
          prompt: reviewPrompt({ pr, headSha, ...(laneKey !== undefined ? { laneKey } : {}), ...(goal !== undefined ? { goal } : {}) }),
        }

        let text: string | undefined
        try {
          text = replyText(await reviewer.call(request))
        } catch (err) {
          return refusal({
            error: `reviewer unavailable: reviewer call failed: ${errorText(err)}`,
            kind: "wrong_state",
            code: "reviewer_unavailable",
            hint: "Fix the reviewer port, then retry the review. No receipt was written.",
            retryable: false,
            pr,
            headSha,
            cleared,
            priorReceiptExisted,
            receiptWritten: false,
            reviewerSource: reviewer.source,
          })
        }
        if (text === undefined) {
          return refusal({
            error: "reviewer unavailable: reviewer returned no readable text; no receipt was written",
            kind: "wrong_state",
            code: "reviewer_unavailable",
            hint: "Return the review text from the reviewer port, then retry.",
            retryable: false,
            pr,
            headSha,
            cleared,
            priorReceiptExisted,
            receiptWritten: false,
            reviewerSource: reviewer.source,
          })
        }

        let scan: ReturnType<typeof scanVerdict>
        try {
          scan = scanVerdict(text)
        } catch (err) {
          return { ...fromError(err, { pr, headSha, cleared, priorReceiptExisted, receiptWritten: false }) }
        }
        if (!scan.ok) {
          return refusal({
            error: scan.error,
            kind: "wrong_state",
            code: scan.code,
            hint: "The reviewer reply must end with exactly one column-zero VERDICT: PASS or VERDICT: BLOCKED line.",
            retryable: false,
            pr,
            headSha,
            cleared,
            priorReceiptExisted,
            receiptWritten: false,
            reviewerSource: reviewer.source,
            ...(scan.line !== undefined ? { line: scan.line } : {}),
          })
        }
        if (scan.verdict === "BLOCKED") {
          return refusal({
            error: "reviewer verdict BLOCKED; no receipt was written and the gate stays closed",
            kind: "wrong_state",
            code: "verdict_blocked",
            hint: "Address the review findings, push a new head, then review again.",
            retryable: false,
            pr,
            headSha,
            verdict: "BLOCKED",
            line: scan.line,
            cleared,
            priorReceiptExisted,
            receiptWritten: false,
            reviewerSource: reviewer.source,
          })
        }

        const gathered = await gatherChecks(pr)
        if (!gathered.ok) {
          return refusal({
            error: `checks unavailable at review time: ${gathered.error}; no receipt was written`,
            kind: "wrong_state",
            code: "checks_unavailable",
            hint: "Fix gh checks access for this pull request, then review again.",
            retryable: false,
            pr,
            headSha,
            verdict: "PASS",
            line: scan.line,
            cleared,
            priorReceiptExisted,
            receiptWritten: false,
            checksUnavailable: true,
            reviewerSource: reviewer.source,
          })
        }

        let receipt: GateReceipt
        try {
          receipt = makeReceipt({
            pr,
            headSha,
            checks: gathered.checks.map((check) => ({ name: check.name, state: check.state })),
            verdict: "PASS",
            at: nowOf(),
          })
        } catch (err) {
          return { ...fromError(err, { pr, headSha, verdict: "PASS", cleared, receiptWritten: false }) }
        }
        try {
          atomicWriteJson(path, receipt)
        } catch (err) {
          return refusal({
            error: `cannot write receipt at ${path}: ${errorText(err)}`,
            kind: "wrong_state",
            code: "receipt_write_failed",
            hint: "Check the data directory is writable, then review again.",
            retryable: false,
            pr,
            headSha,
            verdict: "PASS",
            cleared,
            receiptWritten: false,
          })
        }
        return {
          ok: true,
          pr,
          headSha,
          verdict: "PASS",
          line: scan.line,
          cleared,
          priorReceiptExisted,
          receiptWritten: true,
          receiptPath: path,
          receipt,
          checks: gathered.checks,
          reviewerSource: reviewer.source,
        }
      }

      // --- lane_merge ----------------------------------------------------------------

      const laneMerge = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const pr = prArg(args)
        if (pr === undefined) {
          return mergeRefusal({
            error: "pr is required",
            code: "invalid_pr",
            hint: "Pass pr as the pull request number or id.",
            pr: null,
          })
        }
        const dryRun = args["dryRun"] === true
        const base = { pr, dryRun }

        const probe = await probeGh()
        if (!probe.ok) {
          return mergeRefusal({
            ...base,
            error: `gh is unavailable: ${probe.error ?? "gh probe failed"}`,
            code: "gh_unavailable",
            hint: "Install the GitHub CLI (gh) and confirm gh --version succeeds, then retry.",
          })
        }

        const view = await ghPrView(pr)
        if (!view.ok) {
          return mergeRefusal({
            ...base,
            error: `cannot read live head for pr ${pr}: ${view.error}`,
            code: "head_lookup_failed",
            hint: "Check gh access to this pull request, then retry.",
          })
        }
        const headSha = view.view.headSha
        const branch = view.view.branch
        const withHead = { ...base, headSha, branch }

        let path: string
        try {
          path = receiptPathFor(dataDir, pr, headSha)
        } catch (err) {
          return mergeRefusal({ ...withHead, error: errorText(err), code: "invalid_receipt_path", hint: "Pass a filename-safe pr and head." })
        }

        if (!existsSync(path)) {
          return mergeRefusal({
            ...withHead,
            error: `no receipt at head ${headSha} for pr ${pr}; run lane_review first`,
            code: "no_receipt_at_head",
            hint: "Run lane_review for the current head so a PASS receipt exists at this head.",
            receiptPath: path,
          })
        }
        const receipt = readJsonSafe<GateReceipt>(path)
        if (receipt === undefined) {
          return mergeRefusal({
            ...withHead,
            error: `receipt at ${path} is unreadable`,
            code: "receipt_unreadable",
            hint: "Re-run lane_review to write a fresh receipt.",
            receiptPath: path,
          })
        }
        if (!receiptMatchesHead(receipt, headSha)) {
          return mergeRefusal({
            ...withHead,
            error: `receipt head ${receipt.headSha} does not match live head ${headSha}`,
            code: "stale_receipt",
            hint: "Run lane_review for the current head, then merge.",
            receiptPath: path,
          })
        }
        if (receipt.verdict !== "PASS") {
          return mergeRefusal({
            ...withHead,
            error: `receipt verdict is ${String(receipt.verdict)}, not PASS`,
            code: "receipt_not_pass",
            hint: "A BLOCKED verdict never merges. Fix the findings and review the new head.",
            receiptPath: path,
          })
        }
        const receiptChecks = Array.isArray(receipt.checks) ? receipt.checks : []
        if (receiptChecks.length === 0) {
          return mergeRefusal({
            ...withHead,
            error: "receipt check list is empty",
            code: "empty_checks",
            hint: "Review again once checks exist for this head.",
            receiptPath: path,
          })
        }
        if (!receiptChecks.some((check) => check.state === "pass")) {
          const failing = receiptChecks.find((check) => check.state !== "pass")
          return mergeRefusal({
            ...withHead,
            error: `receipt checks have no passed check${failing !== undefined ? `; first non-passing check is ${failing.name} (${failing.state})` : ""}`,
            code: "checks_failing",
            hint: "Wait for checks to pass, then review again.",
            receiptPath: path,
          })
        }

        const gatheredChecks = await gatherChecks(pr)
        if (!gatheredChecks.ok) {
          return mergeRefusal({
            ...withHead,
            error: `checks unreadable: ${gatheredChecks.error}`,
            code: "checks_unreadable",
            hint: "Fix gh checks access for this pull request, then retry.",
          })
        }
        if (gatheredChecks.checks.length === 0) {
          return mergeRefusal({
            ...withHead,
            error: "live check list is empty",
            code: "empty_checks",
            hint: "Wait for checks to appear for this head, then retry.",
          })
        }
        if (!gatheredChecks.checks.some((check) => check.passed)) {
          const first = gatheredChecks.checks[0]
          return mergeRefusal({
            ...withHead,
            error: `no live check passed${first !== undefined ? `; first check is ${first.name} (${first.state})` : ""}`,
            code: "checks_failing",
            hint: "Wait for at least one check to pass on this head.",
            checks: gatheredChecks.checks,
          })
        }

        if (branch === "") {
          return mergeRefusal({
            ...withHead,
            error: "cannot read workflow runs: pull request view returned no head branch",
            code: "actions_unreadable",
            hint: "Check gh access to this pull request, then retry.",
          })
        }
        const gatheredRuns = await gatherRuns(branch, headSha)
        if (!gatheredRuns.ok) {
          return mergeRefusal({
            ...withHead,
            error: `Actions status unreadable: ${gatheredRuns.error}`,
            code: "actions_unreadable",
            hint: "Fix gh run access for this branch, then retry. The gate stays closed while Actions data is unreadable.",
          })
        }
        if (gatheredRuns.runs.length === 0) {
          return mergeRefusal({
            ...withHead,
            error: `no pull_request workflow runs found for branch ${branch} at head ${headSha}`,
            code: "actions_unreadable",
            hint: "Wait for pull_request workflow runs on this head, then retry.",
          })
        }
        const pending = gatheredRuns.runs.find((run) => run.status !== "completed")
        if (pending !== undefined) {
          return mergeRefusal({
            ...withHead,
            error: `workflow run ${pending.name}${pending.id !== "" ? ` (#${pending.id})` : ""} is not completed (status ${pending.status === "" ? "unknown" : pending.status})`,
            code: "actions_pending",
            hint: "Wait for the workflow runs to complete, then retry.",
            runs: gatheredRuns.runs,
          })
        }
        const failing = gatheredRuns.runs.find((run) => run.conclusion !== "success")
        if (failing !== undefined) {
          return mergeRefusal({
            ...withHead,
            error: `workflow run ${failing.name}${failing.id !== "" ? ` (#${failing.id})` : ""} concluded ${failing.conclusion === "" ? "without a conclusion" : failing.conclusion}, not success`,
            code: "checks_failing",
            hint: "Fix the failing workflow, push a new head, review again, then merge.",
            runs: gatheredRuns.runs,
          })
        }

        if (dryRun) {
          return {
            ok: true,
            result: MERGE_OK_RESULT,
            pr,
            headSha,
            branch,
            dryRun: true,
            receiptPath: path,
            checks: gatheredChecks.checks,
            runs: gatheredRuns.runs,
          }
        }

        const mergeRun = await runGh(["pr", "merge", pr, "--match-head-commit", headSha])
        if (mergeRun.thrown || mergeRun.status !== 0) {
          const detail = mergeRun.stderr.trim() !== "" ? mergeRun.stderr.trim() : `gh pr merge exited with status ${mergeRun.status}`
          return mergeRefusal({
            ...withHead,
            error: `gh pr merge failed: ${truncate(detail, 500)}`,
            code: "merge_failed",
            hint: "Read the gh output, resolve the conflict or branch state, then retry.",
          })
        }
        return {
          ok: true,
          result: MERGE_OK_RESULT,
          pr,
          headSha,
          branch,
          dryRun: false,
          merged: true,
          receiptPath: path,
          checks: gatheredChecks.checks,
          runs: gatheredRuns.runs,
        }
      }

      // --- lane_verify_pr ------------------------------------------------------------

      const laneVerifyPr = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const pr = prArg(args)
        if (pr === undefined) {
          return refusal({
            error: "pr is required",
            kind: "usage",
            code: "invalid_pr",
            hint: "Pass pr as the pull request number or id.",
            retryable: false,
          })
        }
        const probe = await probeGh()
        if (!probe.ok) return { ...ghUnavailable(probe), pr }

        const laneKey = strArg(args, "laneKey", "lane_key")
        let laneSource: string | undefined
        if (laneKey !== undefined) {
          let validatedKey: string
          try {
            validatedKey = validateLaneKey(laneKey)
          } catch (err) {
            return { ...fromError(err, { pr }), code: "invalid_lane_key" }
          }
          const resolution = await resolveLane(validatedKey)
          if (resolution.kind !== "found") return { ...laneResolutionRefusal(resolution, validatedKey), pr }
          laneSource = resolution.source
        }

        const view = await ghPrView(pr)
        if (!view.ok) {
          return refusal({
            error: `cannot read pr ${pr}: ${view.error}`,
            kind: "wrong_state",
            code: "head_lookup_failed",
            hint: "Check gh access to this pull request, then retry.",
            retryable: false,
            pr,
          })
        }
        const headSha = view.view.headSha
        const baseRef = view.view.baseRefName !== "" ? view.view.baseRefName : "main"
        const diffRun = await runGit(["diff", "--name-only", `${baseRef}...${headSha}`])
        if (diffRun.thrown || diffRun.status !== 0) {
          const detail = diffRun.stderr.trim() !== "" ? diffRun.stderr.trim() : `git diff exited with status ${diffRun.status}`
          return refusal({
            error: `cannot list changed files for pr ${pr}: ${detail}`,
            kind: "wrong_state",
            code: "git_diff_failed",
            hint: "Run this inside a checkout that can resolve the base and head refs, then retry.",
            retryable: false,
            pr,
            headSha,
            branch: view.view.branch,
            baseRefName: baseRef,
          })
        }
        const changedFiles = diffRun.stdout.split(/\r\n|\r|\n/).map((line) => line.trim()).filter((line) => line !== "")
        const testFiles = changedFiles.filter((file) => isTestFilePath(file))

        const gathered = await gatherChecks(pr)
        const checksSummary =
          gathered.ok
            ? {
                total: gathered.checks.length,
                passed: gathered.checks.filter((check) => check.passed).length,
                failed: gathered.checks.filter((check) => check.state === "fail").length,
                pending: gathered.checks.filter((check) => check.state === "pending").length,
              }
            : undefined

        return {
          ok: true,
          pr,
          headSha,
          branch: view.view.branch,
          baseRefName: baseRef,
          state: view.view.state,
          hasTestChange: testFiles.length > 0,
          changedFiles,
          testFiles,
          ...(checksSummary !== undefined ? { checksSummary } : { checksUnavailable: true }),
          ...(laneKey !== undefined ? { laneKey, laneRegistrySource: laneSource } : {}),
        }
      }

      // --- lane_claim_done / lane_object_done ------------------------------------------

      const laneClaimDone = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const validated = validateKeyArg(args)
        if ("refusal" in validated) return validated.refusal
        const key = validated.key
        const resolution = await resolveLane(key)
        if (resolution.kind !== "found") return laneResolutionRefusal(resolution, key)
        const laneStatusBefore = laneStatusOf(resolution.lane)
        const written = await writeClaim({ key, evidence: evidenceArg(args), source: "claim_done", laneStatusBefore })
        if (!written.ok) {
          return refusal({
            error: `cannot write claim record for lane "${key}": ${written.error}`,
            kind: "wrong_state",
            code: "claim_write_failed",
            hint: "Check the data directory is writable, then retry.",
            retryable: false,
            key,
          })
        }
        return {
          ok: true,
          key,
          claim: written.claim,
          claimPath: written.claimPath,
          claimedAt: written.claim.claimedAt,
          settlerDueAt: written.claim.settlerDueAt,
          laneStatus: written.claim.laneStatus,
          laneStatusUpdated: written.laneStatusUpdated,
          laneRegistrySource: resolution.source,
          settler: "daemon sweep rechecks claimed lanes about 5 minutes after the claim",
        }
      }

      const laneObjectDone = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const validated = validateKeyArg(args)
        if ("refusal" in validated) return validated.refusal
        const key = validated.key
        const resolution = await resolveLane(key)
        if (resolution.kind !== "found") return laneResolutionRefusal(resolution, key)
        const lane = resolution.lane
        const doneContract = typeof lane["doneContract"] === "string" ? (lane["doneContract"] as string) : ""
        if (doneContract.trim() === "") {
          return refusal({
            error: `lane "${key}" has no done contract`,
            kind: "wrong_state",
            code: "no_done_contract",
            hint: "Set a done contract on the lane (Done = lines) before claiming objective completion.",
            retryable: false,
            key,
          })
        }
        const parsed = parseDoneContract(doneContract)
        if (parsed.problems.length > 0) {
          const verified = parsed.signals.length > 0 ? await verifyDoneSignals(parsed.signals, effectivePorts()) : undefined
          return refusal({
            error: `lane "${key}" done contract has malformed Done lines`,
            kind: "wrong_state",
            code: "done_contract_problems",
            hint: "Fix the malformed Done lines in the lane done contract, then retry.",
            retryable: false,
            key,
            problems: parsed.problems,
            results: verified !== undefined ? verified.results : [],
            verified: false,
          })
        }
        if (parsed.signals.length === 0) {
          return refusal({
            error: `lane "${key}" done contract has no Done signals`,
            kind: "wrong_state",
            code: "no_done_signals",
            hint: "Add at least one Done = signal to the lane done contract, then retry.",
            retryable: false,
            key,
            problems: [],
            results: [],
            verified: false,
          })
        }
        const verified = await verifyDoneSignals(parsed.signals, effectivePorts())
        if (!verified.ok) {
          return refusal({
            error: `lane "${key}" done contract signals did not all pass live verification`,
            kind: "wrong_state",
            code: "done_signals_failed",
            hint: "Satisfy every Done signal, then retry. Each failing signal carries its reason in results.",
            retryable: false,
            key,
            verified: false,
            results: verified.results,
            problems: [],
          })
        }
        const written = await writeClaim({
          key,
          evidence: parsed.signals.map((signal) => signal.raw.trim()),
          source: "object_done",
          laneStatusBefore: laneStatusOf(lane),
        })
        if (!written.ok) {
          return refusal({
            error: `lane "${key}" passed its done contract but the claim record could not be written: ${written.error}`,
            kind: "wrong_state",
            code: "claim_write_failed",
            hint: "Check the data directory is writable, then retry.",
            retryable: false,
            key,
            verified: true,
            results: verified.results,
            problems: [],
          })
        }
        return {
          ok: true,
          verified: true,
          key,
          results: verified.results,
          problems: [],
          claim: written.claim,
          claimPath: written.claimPath,
          claimedAt: written.claim.claimedAt,
          settlerDueAt: written.claim.settlerDueAt,
          laneStatus: written.claim.laneStatus,
          laneStatusUpdated: written.laneStatusUpdated,
          laneRegistrySource: resolution.source,
          settler: "daemon sweep rechecks claimed lanes about 5 minutes after the claim",
        }
      }

      const mergeGateService = {
        merge: laneMerge,
        verify: doneVerify,
      }
      if (ctx.services !== undefined && typeof ctx.services.set === "function") {
        ctx.services.set(MERGE_GATE_SERVICE_KEY, mergeGateService)
      }

      const tools: Record<string, V1ToolDefinition> = {
        lane_review: {
          description:
            "Run a reviewer pass for a pull request pinned to an exact head SHA. Requires gh (probed first; refusal names gh). Clears any prior receipt at that head before reviewing, resolves the live head via gh when headSha is omitted, and calls the injected reviewer port (or a registered review service). The reviewer reply must carry exactly one column-zero VERDICT: PASS or VERDICT: BLOCKED line. Only PASS with checks gathered at review time writes a terminal receipt; BLOCKED, malformed verdicts, an unavailable reviewer, or unavailable checks write no receipt and the gate stays closed.",
          args: {
            type: "object",
            properties: {
              pr: { type: ["string", "number"] },
              headSha: { type: "string" },
              laneKey: { type: "string" },
              goal: { type: "string" },
            },
            required: ["pr"],
          },
          execute: async (args) => laneReview(args),
        },
        lane_merge: {
          description:
            "Merge a pull request only when every gate condition holds live: gh present, a PASS receipt exists at the current head, receipt and live checks are non-empty with at least one pass, and the latest pull_request workflow runs for the branch at this head are all completed with success. Unreadable or empty Actions data refuses. dryRun reports MERGE_OK without merging; a real merge runs gh pr merge --match-head-commit <head>. Every refusal is MERGE_REFUSED with a code.",
          args: {
            type: "object",
            properties: {
              pr: { type: ["string", "number"] },
              dryRun: { type: "boolean" },
            },
            required: ["pr"],
          },
          execute: async (args) => laneMerge(args),
        },
        lane_verify_pr: {
          description:
            "Verify pull request identity and fix-with-test shape: resolves the live head SHA and branch via gh, lists files changed since the base ref via git diff --name-only <base>...<head>, and reports hasTestChange using the test-file heuristic (.test./.spec. infix or suffix, or a test/tests/spec/specs/__tests__ path segment). Includes a checks summary when gh checks are readable. Refuses when gh is unavailable.",
          args: {
            type: "object",
            properties: {
              pr: { type: ["string", "number"] },
              laneKey: { type: "string" },
            },
            required: ["pr"],
          },
          execute: async (args) => laneVerifyPr(args),
        },
        lane_claim_done: {
          description:
            "Record a done claim for a lane resolved through the lane-registry service (direct lane-store fallback labelled in the result). Writes <dataDir>/dori/claims/<key>.json with claimedAt, evidence, laneStatus, and settlerDueAt (claim time plus 5 minutes; a daemon sweep rechecks claimed lanes then). Attempts to move the lane to done-claimed and labels laneStatusUpdated honestly when the registry is read-only.",
          args: {
            type: "object",
            properties: {
              key: { type: "string" },
              evidence: { type: "array", items: { type: "string" } },
            },
            required: ["key"],
          },
          execute: async (args) => laneClaimDone(args),
        },
        lane_object_done: {
          description:
            "Claim objective completion for a lane with a done contract. Parses Done = signals (merged/closed/published/command/file/url) and re-verifies each one live through the gate ports; malformed lines, missing contracts, and any failing signal refuse with per-signal reasons. On full pass it writes the same claim record as lane_claim_done with source object_done.",
          args: {
            type: "object",
            properties: {
              key: { type: "string" },
            },
            required: ["key"],
          },
          execute: async (args) => laneObjectDone(args),
        },
      }

      return { tools }
    },
  })
}

export const doriGate = createDoriGateFeature()

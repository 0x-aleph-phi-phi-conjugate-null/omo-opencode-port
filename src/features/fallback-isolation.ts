import { spawn, type ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, realpath, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join, resolve, sep } from "node:path"
import {
  ApfsBackend,
  BlockCloneBackend,
  BtrfsBackend,
  OverlayfsBackend,
  RcopyBackend,
  ReflinkBackend,
  ZfsBackend,
  ensureIsolation,
} from "@oh-my-opencode/isolation-core"
import { defineFeature, type MicroFeature } from "../kernel/micro-feature.ts"

// fallback: reactive model fallback on session.error. The chain lookup is pure
// (nextModel); the actual switch goes through the injected "model-switcher"
// client port in services (or feature deps), never the prompt injector.
// index.ts registers host-backed switchers (V1 client.session.update, V2
// ctx.session.switchModel) keyed by sessionID. Every attempted switch is
// recorded in "fallback.switches"; undelivered switches and switcher throws
// are logged, never reported as success.
// isolation: real contained spawn. isolation-core clones the source tree
// (filesystem backends; rcopy is the always-available fallback) and the
// command then runs via /bin/sh -c with a scrubbed env and a cwd contained
// in that workspace. That is workspace+env containment, not an OS sandbox:
// a command can still reference absolute paths outside the workspace.

export interface SwitchModelInput {
  sessionID?: string
  providerID: string
  fromModelID: string
  toModelID: string
  agent?: string
}

export interface SwitchModelPort {
  switchModel(input: SwitchModelInput): Promise<unknown> | unknown
}

export interface FallbackConfig {
  chains?: Record<string, string[]>
}

export interface FallbackFeatureDeps {
  switchModel?: SwitchModelPort | ((input: SwitchModelInput) => Promise<unknown> | unknown)
}

export const MODEL_SWITCHER_KEY = "model-switcher"
export const FALLBACK_SWITCHES_KEY = "fallback.switches"

export function nextModel(chain: string[], current: string): string | undefined {
  if (chain.length === 0) return undefined
  const exact = chain.indexOf(current)
  if (exact >= 0) return chain[exact + 1]
  const suffix = chain.findIndex(
    (entry) => entry.endsWith(`/${current}`) || current.endsWith(`/${entry}`),
  )
  if (suffix >= 0) return chain[suffix + 1]
  return chain[0]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function strField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function parseFallbackConfig(input: unknown): FallbackConfig {
  if (!isRecord(input)) return {}
  const raw = input["chains"]
  if (!isRecord(raw)) return {}
  const chains: Record<string, string[]> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (Array.isArray(value)) chains[key] = value.filter((v): v is string => typeof v === "string")
  }
  return { chains }
}

function switchesOf(services: Map<string, unknown>): unknown[] {
  const existing = services.get(FALLBACK_SWITCHES_KEY)
  if (Array.isArray(existing)) return existing
  const created: unknown[] = []
  services.set(FALLBACK_SWITCHES_KEY, created)
  return created
}

async function invokeSwitcher(port: unknown, input: SwitchModelInput): Promise<boolean> {
  if (typeof port === "function") {
    await (port as (i: SwitchModelInput) => unknown)(input)
    return true
  }
  if (!isRecord(port)) return false
  const candidateKeys = ["switchModel", "switch", "setModel", "updateModel"] as const
  for (const key of candidateKeys) {
    const fn = port[key]
    if (typeof fn === "function") {
      await (fn as (i: SwitchModelInput) => unknown).call(port, input)
      return true
    }
  }
  return false
}

export interface ModelRef {
  providerID: string
  id: string
}

export function modelRefOf(input: SwitchModelInput): ModelRef {
  const to = input.toModelID.trim()
  const slash = to.indexOf("/")
  if (slash > 0) return { providerID: to.slice(0, slash), id: to.slice(slash + 1) }
  return { providerID: input.providerID, id: to }
}

function boundFn(record: unknown, key: string): ((arg: never) => unknown) | undefined {
  if (!isRecord(record)) return undefined
  const fn = record[key]
  return typeof fn === "function" ? (fn as (arg: never) => unknown).bind(record) : undefined
}

function requireSessionID(input: SwitchModelInput): string {
  if (!input.sessionID) {
    throw new Error("model switch unavailable: sessionID missing on fallback event")
  }
  return input.sessionID
}

async function callSessionUpdate(
  update: (arg: never) => unknown,
  sessionID: string,
  model: ModelRef,
): Promise<unknown> {
  try {
    return await update({ path: { id: sessionID }, body: { model } } as never)
  } catch {
    const modelText = model.providerID ? `${model.providerID}/${model.id}` : model.id
    return await update({ path: { id: sessionID }, body: { model: modelText } } as never)
  }
}

/** V1 host switcher: structural client.session.update({path:{id}, body:{model}}). */
export function createHostModelSwitcher(client: unknown): SwitchModelPort {
  return {
    async switchModel(input: SwitchModelInput): Promise<unknown> {
      const sessionID = requireSessionID(input)
      const session = isRecord(client) ? client["session"] : undefined
      const model = modelRefOf(input)
      const update = boundFn(session, "update")
      if (update) return await callSessionUpdate(update, sessionID, model)
      const alt = boundFn(session, "switchModel") ?? boundFn(session, "setModel") ?? boundFn(session, "switch")
      if (alt) {
        return await alt({ sessionID, modelID: model.id, providerID: model.providerID, model } as never)
      }
      throw new Error("model switch unavailable: host client session has no update/switchModel/setModel port")
    },
  }
}

/** V2 host switcher: structural ctx.session.switchModel({sessionID, modelID}), guarded. */
export function createV2ModelSwitcher(session: unknown): SwitchModelPort {
  return {
    async switchModel(input: SwitchModelInput): Promise<unknown> {
      const sessionID = requireSessionID(input)
      if (!isRecord(session)) {
        throw new Error("model switch unavailable: no V2 session port")
      }
      const model = modelRefOf(input)
      const switchModel = boundFn(session, "switchModel")
      if (switchModel) return await switchModel({ sessionID, modelID: input.toModelID } as never)
      const update = boundFn(session, "update")
      if (update) return await callSessionUpdate(update, sessionID, model)
      const alt = boundFn(session, "setModel") ?? boundFn(session, "switch")
      if (alt) {
        return await alt({ sessionID, modelID: input.toModelID, providerID: model.providerID, model } as never)
      }
      throw new Error("model switch unavailable: V2 session has no switchModel/update/setModel port")
    },
  }
}

interface SessionErrorView {
  type: string
  properties: Record<string, unknown>
  sessionID?: string
  agent?: string
}

function errorViewOf(input: unknown): SessionErrorView | undefined {
  if (!isRecord(input)) return undefined
  const eventRaw = isRecord(input["event"]) ? input["event"] : input
  const type = strField(eventRaw, "type")
  if (!type) return undefined
  const properties = isRecord(eventRaw["properties"]) ? eventRaw["properties"] : {}
  return {
    type,
    properties,
    sessionID: strField(eventRaw, "sessionID") ?? strField(properties, "sessionID"),
    agent: strField(properties, "agent") ?? strField(properties, "agentID") ?? strField(eventRaw, "agent"),
  }
}

function chainFor(config: FallbackConfig, view: SessionErrorView): string[] | undefined {
  const chains = config.chains ?? {}
  const providerID = strField(view.properties, "providerID") ?? ""
  const modelID = strField(view.properties, "modelID") ?? strField(view.properties, "model") ?? ""
  const keys = [
    view.agent,
    providerID || undefined,
    providerID && modelID ? `${providerID}/${modelID}` : undefined,
    "*",
    "default",
  ]
  for (const key of keys) {
    if (key && Array.isArray(chains[key]) && chains[key].length > 0) return chains[key]
  }
  return undefined
}

export function createFallbackFeature(deps: FallbackFeatureDeps = {}): MicroFeature<FallbackConfig> {
  return defineFeature({
    name: "fallback",
    apiVersion: 1,
    provides: ["fallback"],
    configSchema: { parse: parseFallbackConfig },
    init(ctx) {
      const switches = switchesOf(ctx.services)
      const handler = async (...args: unknown[]): Promise<void> => {
        const view = errorViewOf(args[0])
        if (!view || view.type !== "session.error") return
        const providerID = strField(view.properties, "providerID") ?? ""
        const modelID = strField(view.properties, "modelID") ?? strField(view.properties, "model") ?? ""
        const chain = chainFor(ctx.config, view)
        if (!chain) return
        const next = nextModel(chain, modelID)
        if (!next || next === modelID) return
        const record: SwitchModelInput = {
          providerID,
          fromModelID: modelID,
          toModelID: next,
          ...(view.sessionID ? { sessionID: view.sessionID } : {}),
          ...(view.agent ? { agent: view.agent } : {}),
        }
        switches.push(record)
        const port = ctx.services.get(MODEL_SWITCHER_KEY) ?? deps.switchModel
        try {
          const delivered = await invokeSwitcher(port, record)
          if (!delivered) {
            ctx.log("[fallback] model switch not delivered; no model-switcher port registered", { ...record })
          }
        } catch (err) {
          ctx.log("[fallback] model switch failed", {
            error: err instanceof Error ? err.message : String(err),
            ...record,
          })
        }
      }
      return {
        hooks: [
          {
            slot: "event",
            mode: "open",
            handler: handler as (...args: never[]) => unknown,
          },
        ],
      }
    },
  })
}

export const ISOLATION_LEVEL = "workspace+env" as const
export const ISOLATED_SPAWN_DEFAULT_TIMEOUT_MS = 30_000
const ISOLATED_SPAWN_MAX_TIMEOUT_MS = 300_000
const ISOLATED_SPAWN_OUTPUT_CAP_BYTES = 64 * 1024

export interface IsolatedSpawnInput {
  command?: string
  prompt?: string
  cwd?: string
  timeoutMs?: number
}

export interface IsolatedSpawnResult {
  ok: boolean
  exitCode: number | null
  stdout: string
  stderr: string
  workspace: string
  isolationLevel: typeof ISOLATION_LEVEL
  timedOut: boolean
  error?: string
}

function refused(error: string, message: string): IsolatedSpawnResult {
  return {
    ok: false,
    exitCode: null,
    stdout: "",
    stderr: message,
    workspace: "",
    isolationLevel: ISOLATION_LEVEL,
    timedOut: false,
    error,
  }
}

function parseTimeoutMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return ISOLATED_SPAWN_DEFAULT_TIMEOUT_MS
  }
  return Math.min(Math.floor(value), ISOLATED_SPAWN_MAX_TIMEOUT_MS)
}

function cwdEscapesWorkspace(rawCwd: string): boolean {
  const sentinel = resolve("/__omo_isolated_workspace__")
  const candidate = isAbsolute(rawCwd) ? resolve(rawCwd) : resolve(sentinel, rawCwd)
  return candidate !== sentinel && !candidate.startsWith(sentinel + sep)
}

async function createIsolatedWorkspace(sourceRoot: string): Promise<string> {
  try {
    await stat(sourceRoot)
    const handle = await ensureIsolation({
      repoRoot: sourceRoot,
      id: `spawn-${randomUUID()}`,
      backends: [
        new ApfsBackend(),
        new BtrfsBackend(),
        new ZfsBackend(),
        new ReflinkBackend(),
        new OverlayfsBackend(),
        new BlockCloneBackend(),
        new RcopyBackend(),
      ],
    })
    return handle.mergedDir
  } catch {
    return mkdtemp(join(tmpdir(), "omo-isolated-"))
  }
}

async function resolveRunDir(workspace: string, rawCwd: string | undefined): Promise<string | undefined> {
  const candidate = rawCwd ? resolve(workspace, rawCwd) : workspace
  await mkdir(candidate, { recursive: true })
  const realWorkspace = await realpath(workspace)
  const realCandidate = await realpath(candidate)
  if (realCandidate !== realWorkspace && !realCandidate.startsWith(realWorkspace + sep)) return undefined
  return realCandidate
}

function killProcessTree(child: ChildProcess): void {
  if (process.platform !== "win32" && child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGKILL")
      return
    } catch {
      // fall through to the direct kill
    }
  }
  try {
    child.kill("SIGKILL")
  } catch {
    // child already gone
  }
}

interface ContainedRun {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  spawnError?: string
}

function runContained(command: string, runDir: string, workspace: string, timeoutMs: number): Promise<ContainedRun> {
  return new Promise((resolvePromise) => {
    const isWin = process.platform === "win32"
    const env: Record<string, string> = {
      PATH: process.env["PATH"] && process.env["PATH"].length > 0 ? process.env["PATH"] : "/usr/local/bin:/usr/bin:/bin",
      HOME: workspace,
      TMPDIR: workspace,
    }
    let child: ChildProcess
    try {
      child = spawn(isWin ? "cmd.exe" : "/bin/sh", isWin ? ["/d", "/s", "/c", command] : ["-c", command], {
        cwd: runDir,
        env,
        detached: !isWin,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      })
    } catch (err) {
      resolvePromise({
        exitCode: null,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
        timedOut: false,
        spawnError: err instanceof Error ? err.message : String(err),
      })
      return
    }

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let timedOut = false
    let truncated = false
    let settled = false

    const timer = setTimeout(() => {
      timedOut = true
      killProcessTree(child)
    }, timeoutMs)

    const collect = (which: "stdout" | "stderr") => (chunk: Buffer) => {
      if (truncated) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      const used = which === "stdout" ? stdoutBytes : stderrBytes
      const room = ISOLATED_SPAWN_OUTPUT_CAP_BYTES - used
      if (buf.length <= room) {
        if (which === "stdout") {
          stdoutChunks.push(buf)
          stdoutBytes += buf.length
        } else {
          stderrChunks.push(buf)
          stderrBytes += buf.length
        }
        return
      }
      if (room > 0) {
        if (which === "stdout") {
          stdoutChunks.push(buf.subarray(0, room))
          stdoutBytes += room
        } else {
          stderrChunks.push(buf.subarray(0, room))
          stderrBytes += room
        }
      }
      truncated = true
      killProcessTree(child)
    }
    child.stdout?.on("data", collect("stdout"))
    child.stderr?.on("data", collect("stderr"))

    const settle = (run: ContainedRun) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(run)
    }

    child.once("error", (err) => {
      settle({
        exitCode: null,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8") || err.message,
        timedOut,
        spawnError: err.message,
      })
    })
    child.once("close", (code, signal) => {
      settle({
        exitCode: timedOut || truncated || signal !== null ? null : code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
      })
    })
  })
}

async function executeIsolatedSpawn(
  args: unknown,
  sourceRoot: string,
): Promise<IsolatedSpawnResult> {
  const record = isRecord(args) ? args : {}
  const command = strField(record, "command") ?? strField(record, "prompt")
  if (!command) return refused("missing_command", "isolated_spawn requires a command (or legacy prompt) string")
  const rawCwd = strField(record, "cwd")
  if (rawCwd !== undefined && cwdEscapesWorkspace(rawCwd)) {
    return refused("cwd_escape_refused", `cwd "${rawCwd}" escapes the isolated workspace`)
  }
  const timeoutMs = parseTimeoutMs(record["timeoutMs"])
  const created = await createIsolatedWorkspace(sourceRoot)
  let workspace: string
  try {
    workspace = await realpath(created)
  } catch {
    workspace = created
  }
  const runDir = await resolveRunDir(workspace, rawCwd).catch(() => undefined)
  if (runDir === undefined) {
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: `cwd "${rawCwd ?? ""}" escapes the isolated workspace`,
      workspace,
      isolationLevel: ISOLATION_LEVEL,
      timedOut: false,
      error: "cwd_escape_refused",
    }
  }
  const run = await runContained(command, runDir, workspace, timeoutMs)
  if (run.spawnError !== undefined) {
    return {
      ok: false,
      exitCode: null,
      stdout: run.stdout,
      stderr: run.stderr,
      workspace,
      isolationLevel: ISOLATION_LEVEL,
      timedOut: run.timedOut,
      error: "spawn_failed",
    }
  }
  return {
    ok: !run.timedOut && run.exitCode === 0,
    exitCode: run.exitCode,
    stdout: run.stdout,
    stderr: run.stderr,
    workspace,
    isolationLevel: ISOLATION_LEVEL,
    timedOut: run.timedOut,
  }
}

export function createIsolationFeature(): MicroFeature {
  return defineFeature({
    name: "isolation",
    apiVersion: 1,
    claims: { tools: ["isolated_spawn"] },
    init(ctx) {
      const sourceRoot =
        ctx.paths.projectDir || ctx.location.worktree || ctx.location.directory || process.cwd()
      return {
        tools: {
          isolated_spawn: {
            description:
              "Run a shell command in an isolated workspace: an isolation-core filesystem clone of the project when available, else a fresh temp dir. Env is scrubbed to PATH plus HOME and TMPDIR set to the workspace, cwd must be a relative subdir inside the workspace, timeout defaults to 30s (timeoutMs), output is capped at 64KB per stream, and the workspace is retained for inspection. This is workspace+env containment, not an OS-level sandbox. Args: command (or legacy prompt), cwd?, timeoutMs?. Returns {ok, exitCode, stdout, stderr, workspace, isolationLevel: 'workspace+env', timedOut}.",
            args: {
              command: { type: "string" },
              prompt: { type: "string" },
              cwd: { type: "string" },
              timeoutMs: { type: "number" },
            },
            async execute(args: unknown) {
              return executeIsolatedSpawn(args, sourceRoot)
            },
          },
        },
      }
    },
  })
}

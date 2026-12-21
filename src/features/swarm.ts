import type { V1ToolDefinition } from "../kernel/host-types.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { proposePlan, replan } from "./swarm/captain.ts"
import { CapyCloudClient, resolveCloudSettings } from "./swarm/cloud-client.ts"
import { executeCodemode, runCodemodeBatch, type CodemodeCall } from "./swarm/codemode.ts"
import { compactThreadRead, type ThreadMessage } from "./swarm/compact-read.ts"
import { SwarmDrive } from "./swarm/drive.ts"
import { IssueBoard } from "./swarm/issue-board.ts"
import { assertCanRaiseLimit, checkDispatch, isParkedAtCap, spendFraction } from "./swarm/limits.ts"
import { evaluateSend, opensReplyTurn } from "./swarm/messaging.ts"
import { swarmRootDir } from "./swarm/paths.ts"
import { SwarmStore } from "./swarm/store.ts"
import type { NodeTier, SwarmLimits, SwarmNode, WakeEventKind } from "./swarm/types.ts"
import { assertBlindVerifier, buildVerificationKit, recordVerdict, type Finding } from "./swarm/verifier.ts"
import { WakeCoalescer } from "./swarm/wake-coalesce.ts"
import { SwarmWorktrees } from "./swarm/worktree.ts"

// swarm microlith: Capy Swarms parity (Captain limits, Drive CAS, Issue
// Board, blind verification), ported from packages/omo-opencode
// src/features/swarm. Local mode is the default backend: state lives under
// <project>/.omo/swarm/<id>/ and each crew thread gets an isolated git
// worktree as its local "VM". Cloud mode is opt-in via swarm.cloud_*
// config or CAPY_* env credentials. Tools always register and are gated
// per call on swarm.enabled (teams precedent); disabled calls return a
// notice instead of acting.

export const SWARM_TOOLS = [
  "swarm_ask_answer",
  "swarm_ask_list",
  "swarm_cloud_goal_create",
  "swarm_cloud_goal_list",
  "swarm_cloud_status",
  "swarm_codemode_batch",
  "swarm_compact_read",
  "swarm_create",
  "swarm_drive_history",
  "swarm_drive_read",
  "swarm_drive_write",
  "swarm_execute",
  "swarm_issue_claim",
  "swarm_issue_create",
  "swarm_issue_update",
  "swarm_launch_crew",
  "swarm_raise_limit",
  "swarm_record_spend",
  "swarm_send_message",
  "swarm_status",
  "swarm_verify_prepare",
  "swarm_verify_record",
  "swarm_wake_enqueue",
  "swarm_wake_flush",
] as const

export interface SwarmConfig {
  enabled?: boolean
  base_dir?: string | null
  default_spend_cap_usd?: number
  default_crew_memory_gb?: number
  default_allowed_models?: string[]
  probe_first?: boolean
  pilot_threshold_issues?: number
  wake_coalesce_ms?: number
  crew_vm_memory_gb?: number
  max_concurrent_crews?: number
  codemode_max_parallel?: number
  cloud_enabled?: boolean
  cloud_base_url?: string
  cloud_api_key?: string
  cloud_org_id?: string
  cloud_captain_id?: string
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}
function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
function parseConfig(input: unknown): SwarmConfig {
  if (!isRecord(input)) return {}
  const nested = isRecord(input["swarm"]) ? input["swarm"] : input
  return nested as SwarmConfig
}
function swarmSection(v: unknown): Record<string, unknown> | undefined {
  if (!isRecord(v)) return undefined
  if (isRecord(v["swarm"])) return v["swarm"]
  return v
}
function effectiveConfig(ctx: FeatureContext<SwarmConfig>): SwarmConfig {
  const fromOptions = swarmSection(ctx.options)
  const base = (ctx.config ?? {}) as SwarmConfig
  if (!fromOptions) return base
  return { ...base, ...(fromOptions as SwarmConfig) }
}
function readEnabled(ctx: FeatureContext<SwarmConfig>): boolean {
  const cfg = effectiveConfig(ctx)
  if (typeof cfg.enabled === "boolean") return cfg.enabled
  return false
}

// Child-session dispatch, mirroring workflow-dag's default session-runner:
// session.create({body:{title,parentID,model:{providerID,id}}}) then the
// prompt gate delivers the prompt. Hosts without session.create fail soft
// (dispatchError on the result, crew worktree still allocated).
function resolveSessionCreate(client: unknown): ((input: { body: Record<string, unknown> }) => Promise<unknown>) | undefined {
  if (!isRecord(client)) return undefined
  const session = client["session"]
  if (!isRecord(session)) return undefined
  const fn = session["create"]
  if (typeof fn !== "function") return undefined
  return (input) => (fn as (this: unknown, i: { body: Record<string, unknown> }) => Promise<unknown>).call(session, input)
}
function childSessionIdOf(raw: unknown): string | undefined {
  let cur: unknown = raw
  for (let depth = 0; depth < 5; depth += 1) {
    if (typeof cur === "string" && cur.length > 0) return cur
    if (!isRecord(cur)) return undefined
    const id = cur["id"] ?? cur["sessionID"] ?? cur["sessionId"]
    if (typeof id === "string" && id.length > 0) return id
    cur = cur["data"] ?? cur["session"]
    if (cur === undefined) return undefined
  }
  return undefined
}
function modelRefOf(model: string): { providerID: string; id: string } | undefined {
  const slash = model.indexOf("/")
  if (slash <= 0 || slash === model.length - 1) return undefined
  return { providerID: model.slice(0, slash), id: model.slice(slash + 1) }
}

const WAKE_KINDS: readonly WakeEventKind[] = ["complete", "progress", "failure", "refusal", "ask-open", "archive", "pr-merged"]

export function createSwarmFeature(): MicroFeature<SwarmConfig> {
  return defineFeature<SwarmConfig>({
    name: "swarm",
    apiVersion: 1,
    provides: ["swarm"],
    claims: { tools: [...SWARM_TOOLS] },
    configSchema: { parse: parseConfig },
    async init(ctx) {
      const projectDir = ctx.paths.projectDir || ctx.location.directory || ctx.location.worktree
      const cfg = (): SwarmConfig => effectiveConfig(ctx)
      const disabled = (): Record<string, unknown> => ({
        ok: false,
        disabled: true,
        error: "swarm disabled",
        notice: "Swarm tools are disabled. Enable swarm.enabled=true in config to use them.",
      })
      const guard = <T>(fn: () => T): T | Record<string, unknown> => {
        if (!readEnabled(ctx)) return disabled()
        try {
          return fn()
        } catch (e) {
          return { ok: false, error: errMsg(e) }
        }
      }
      const guardAsync = async <T>(fn: () => Promise<T>): Promise<T | Record<string, unknown>> => {
        if (!readEnabled(ctx)) return disabled()
        try {
          return await fn()
        } catch (e) {
          return { ok: false, error: errMsg(e) }
        }
      }
      const baseDir = (): string | null => cfg().base_dir ?? null
      const openStore = (swarmId: string): SwarmStore =>
        new SwarmStore({ projectRoot: projectDir, id: swarmId, baseDir: baseDir() })
      const swarmRoot = (swarmId: string): string =>
        swarmRootDir({ projectRoot: projectDir, swarmId, baseDir: baseDir() })
      const openDrive = (swarmId: string): SwarmDrive => new SwarmDrive(`${swarmRoot(swarmId)}/drive`)
      const openIssues = (swarmId: string): IssueBoard => new IssueBoard(`${swarmRoot(swarmId)}/issues-board`)
      const requireState = (swarmId: string) => {
        const state = openStore(swarmId).load()
        if (!state) throw new Error(`swarm not found: ${swarmId}`)
        return state
      }
      const coalescers = new Map<string, WakeCoalescer>()
      const coalescerFor = (swarmId: string): WakeCoalescer => {
        const existing = coalescers.get(swarmId)
        if (existing) return existing
        const created = new WakeCoalescer({ holdMs: cfg().wake_coalesce_ms ?? 3000 })
        coalescers.set(swarmId, created)
        return created
      }

      const strArg = (args: Record<string, unknown>, ...keys: string[]): string => {
        for (const key of keys) {
          const v = args[key]
          if (typeof v === "string" && v.trim() !== "") return v.trim()
        }
        return ""
      }
      const numArg = (args: Record<string, unknown>, key: string): number | undefined => {
        const v = args[key]
        return typeof v === "number" && Number.isFinite(v) ? v : undefined
      }
      const boolArg = (args: Record<string, unknown>, key: string): boolean | undefined => {
        const v = args[key]
        return typeof v === "boolean" ? v : undefined
      }
      const strArrArg = (args: Record<string, unknown>, key: string): string[] | undefined => {
        const v = args[key]
        return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined
      }
      const obj = { type: "object", properties: {} } as Record<string, unknown>
      const schema = (properties: Record<string, unknown>, required: string[]): Record<string, unknown> => ({
        type: "object",
        properties,
        required,
      })
      const S = { type: "string" }
      const N = { type: "number" }
      const B = { type: "boolean" }
      const gatedDesc = "Tools are disabled unless swarm.enabled=true; when disabled they return a disabled notice instead of acting."

      const tools: Record<string, V1ToolDefinition> = {
        swarm_create: {
          description: `Create a Capy-style swarm: the Captain proposes limits and waits for approval before any worker launches. Returns plan tiers (pilot/suggested/extended/custom) and an approval Ask. Large sweeps force a pilot probe first. ${gatedDesc}`,
          args: schema(
            { swarm_id: S, goal: S, verification_bar: S, spend_cap_usd: N, crew_memory_gb: N, allowed_models: { type: "array", items: S }, open_issue_count: N },
            ["swarm_id", "goal"],
          ),
          execute: async (args) =>
            guard(() => {
              const swarmId = strArg(args, "swarm_id", "swarmId")
              const goal = strArg(args, "goal")
              if (!swarmId) throw new Error("swarm_create requires a non-empty swarm_id")
              if (!goal) throw new Error("swarm_create requires a non-empty goal")
              const c = cfg()
              const suggestedSpend = numArg(args, "spend_cap_usd") ?? c.default_spend_cap_usd ?? 500
              const suggestedMemory = numArg(args, "crew_memory_gb") ?? c.default_crew_memory_gb ?? 64
              const tiers = proposePlan({
                openIssueCount: numArg(args, "open_issue_count") ?? 0,
                suggestedSpendUsd: suggestedSpend,
                suggestedCrewMemoryGb: suggestedMemory,
                pilotThresholdIssues: c.pilot_threshold_issues ?? 20,
                probeFirst: c.probe_first ?? true,
              })
              const limits: SwarmLimits = {
                spendCapUsd: numArg(args, "spend_cap_usd") ?? c.default_spend_cap_usd ?? null,
                crewMemoryGb: numArg(args, "crew_memory_gb") ?? c.default_crew_memory_gb ?? null,
                allowedModels: strArrArg(args, "allowed_models") ?? c.default_allowed_models ?? [],
              }
              const store = openStore(swarmId)
              const state = store.create({
                goal,
                verificationBar: strArg(args, "verification_bar") || null,
                limits,
                status: "awaiting_approval",
              })
              const ask = store.addAsk({
                kind: "approval",
                title: `Approve swarm ${swarmId}`,
                body: `Goal: ${goal}\nTiers: ${tiers.map((t) => `${t.name} $${t.spendCapUsd} / ${t.crewMemoryGb}GB${t.probeFirst ? " (probe first)" : ""}`).join("; ")}`,
                proposedLimits: limits,
              })
              return { ok: true, status: state.status, tiers, ask, limits }
            }),
        },
        swarm_status: {
          description: `Read durable swarm state and the Captain's deterministic re-plan from committed rows. ${gatedDesc}`,
          args: schema({ swarm_id: S }, ["swarm_id"]),
          execute: async (args) =>
            guard(() => {
              const state = requireState(strArg(args, "swarm_id", "swarmId"))
              return {
                ok: true,
                id: state.id,
                goal: state.goal,
                verificationBar: state.verificationBar,
                status: state.status,
                limits: state.limits,
                spentUsd: state.spentUsd,
                spendFraction: spendFraction(state.limits, state.spentUsd),
                runningMemoryGb: state.runningMemoryGb,
                crew: state.crew,
                openAsks: state.asks.filter((a) => a.status === "open"),
                replan: replan(state),
              }
            }),
        },
        swarm_launch_crew: {
          description: `Launch one crew thread in its own isolated worktree (the local VM) and, when prompt is given, dispatch a real OpenCode subagent session on the given model to do the work there. Runs Captain checks first: model allowlist, spend below cap, crew-memory headroom. Blocked launches return the refusal and open one Ask. ${gatedDesc}`,
          args: schema(
            { swarm_id: S, crew_id: S, title: S, model: S, prompt: S, memory_gb: N, isolated: B, parent_crew_id: S },
            ["swarm_id", "crew_id", "title", "model"],
          ),
          execute: async (args, toolCtx) =>
            guardAsync(async () => {
              const swarmId = strArg(args, "swarm_id", "swarmId")
              const crewId = strArg(args, "crew_id", "crewId")
              const model = strArg(args, "model")
              const store = openStore(swarmId)
              const state = requireState(swarmId)
              if (state.status === "awaiting_approval") {
                throw new Error("swarm plan is awaiting approval; resolve the approval Ask before launching crew")
              }
              const c = cfg()
              const memoryGb = numArg(args, "memory_gb") ?? c.crew_vm_memory_gb ?? 8
              const running = state.crew.filter((x) => x.status === "running").length
              const maxCrew = c.max_concurrent_crews ?? 32
              const block = checkDispatch({
                limits: state.limits,
                spentUsd: state.spentUsd,
                runningMemoryGb: state.runningMemoryGb,
                model,
                nextCrewMemoryGb: memoryGb,
              })
              if (block.blocked || running >= maxCrew) {
                const reason = block.blocked
                  ? `${block.reason}: ${block.detail}`
                  : `crew concurrency ${running} reached max_concurrent_crews=${maxCrew}`
                store.addAsk({ kind: "decision", title: `Launch blocked: ${crewId}`, body: reason, proposedLimits: null })
                return { ok: false, blocked: true, error: reason }
              }
              const parentCrewId = strArg(args, "parent_crew_id") || null
              const parent = parentCrewId ? state.crew.find((x) => x.id === parentCrewId) : undefined
              const worktrees = new SwarmWorktrees({ projectRoot: projectDir, swarmRoot: store.root })
              const alloc = worktrees.ensureThreadWorktree({
                threadId: crewId,
                parentWorktreePath: parent?.worktreePath ?? null,
                isolated: boolArg(args, "isolated") ?? false,
              })
              // Dispatch a real OpenCode subagent session when a prompt is
              // given. Fail-soft: a host without session.create (or a failed
              // prompt-gate dispatch) still launches the crew worktree and
              // reports dispatchError instead of throwing the launch away.
              const promptText = strArg(args, "prompt")
              let childSessionId: string | undefined
              let dispatchError: string | undefined
              if (promptText) {
                const create = resolveSessionCreate(ctx.client)
                if (!create) {
                  dispatchError = "host client cannot create child sessions: client.session.create is not a function"
                } else {
                  try {
                    const ref = modelRefOf(model)
                    const created = await create({
                      body: {
                        title: `${swarmId}/${crewId}: ${strArg(args, "title")}`,
                        ...(toolCtx?.sessionID ? { parentID: toolCtx.sessionID } : {}),
                        ...(ref ? { model: ref } : {}),
                      },
                    })
                    childSessionId = childSessionIdOf(created)
                    if (!childSessionId) {
                      dispatchError = "client.session.create returned no session id"
                    } else {
                      const text = `You are crew ${crewId} in swarm ${swarmId}. Work in ${alloc.path} (your isolated worktree). Hand off files via swarm_drive_write and claim work via swarm_issue_claim. Task:\n\n${promptText}`
                      const gate = await ctx.injector.inject({ sessionID: childSessionId, text, source: "swarm" })
                      if (gate.status !== "dispatched") {
                        dispatchError = `prompt gate did not dispatch to child session ${childSessionId}: status=${gate.status}`
                      }
                    }
                  } catch (e) {
                    dispatchError = errMsg(e)
                  }
                }
              }
              const next = store.mutate((s) => ({
                ...s,
                runningMemoryGb: s.runningMemoryGb + memoryGb,
                crew: [
                  ...s.crew,
                  {
                    id: crewId,
                    title: strArg(args, "title"),
                    model,
                    memoryGb,
                    worktreePath: alloc.path,
                    isolated: alloc.isolated,
                    parentCrewId,
                    ...(childSessionId ? { childSessionId } : {}),
                    status: "running" as const,
                  },
                ],
              }))
              return {
                ok: true,
                crewId,
                worktreePath: alloc.path,
                isolated: alloc.isolated,
                status: next.status,
                ...(childSessionId ? { childSessionId } : {}),
                ...(dispatchError ? { dispatchError } : {}),
              }
            }),
        },
        swarm_record_spend: {
          description: `Record spend against the swarm ledger. Reaching the cap parks the fleet and opens exactly one limit Ask; only a person can raise the cap afterwards. ${gatedDesc}`,
          args: schema({ swarm_id: S, amount_usd: N, note: S }, ["swarm_id", "amount_usd"]),
          execute: async (args) =>
            guard(() => {
              const swarmId = strArg(args, "swarm_id", "swarmId")
              const amount = numArg(args, "amount_usd")
              if (amount === undefined || amount <= 0) throw new Error("swarm_record_spend requires a positive amount_usd")
              const store = openStore(swarmId)
              const state = requireState(swarmId)
              const spentUsd = state.spentUsd + amount
              const parked = isParkedAtCap(state.limits, spentUsd)
              store.mutate((s) => ({ ...s, spentUsd, status: parked ? "parked" : s.status }))
              let ask = null
              if (parked) {
                const note = strArg(args, "note")
                ask = store.addAsk({
                  kind: "limit-exhausted",
                  title: `Spend cap reached for ${swarmId}`,
                  body: `Spent $${spentUsd.toFixed(2)} against cap $${state.limits.spendCapUsd ?? "none"}. Fleet parked; a person must raise the limit to continue.${note ? ` Last spend: ${note}` : ""}`,
                  proposedLimits: null,
                })
              }
              return { ok: true, spentUsd, parked, ask }
            }),
        },
        swarm_drive_write: {
          description: `Write to the swarm Drive (shared handoff store). Per-path CAS: pass expected_version to write only against the version you read. write_id makes retries idempotent across crashes. ${gatedDesc}`,
          args: schema({ swarm_id: S, path: S, content: S, author: S, write_id: S, expected_version: N }, ["swarm_id", "path", "content", "author", "write_id"]),
          execute: async (args) =>
            guard(() => {
              const path = strArg(args, "path")
              const result = openDrive(strArg(args, "swarm_id", "swarmId")).write({
                path,
                content: typeof args["content"] === "string" ? args["content"] : "",
                author: strArg(args, "author"),
                writeId: strArg(args, "write_id", "writeId"),
                expectedVersion: numArg(args, "expected_version"),
              })
              return { ok: true, path, ...result }
            }),
        },
        swarm_drive_read: {
          description: `Read a Drive file with its current CAS version and blob hash. ${gatedDesc}`,
          args: schema({ swarm_id: S, path: S }, ["swarm_id", "path"]),
          execute: async (args) =>
            guard(() => {
              const path = strArg(args, "path")
              const read = openDrive(strArg(args, "swarm_id", "swarmId")).read(path)
              return { ok: true, path, ...read }
            }),
        },
        swarm_drive_history: {
          description: `List the per-path version history of a Drive file. ${gatedDesc}`,
          args: schema({ swarm_id: S, path: S }, ["swarm_id", "path"]),
          execute: async (args) =>
            guard(() => {
              const path = strArg(args, "path")
              return { ok: true, path, history: openDrive(strArg(args, "swarm_id", "swarmId")).history(path) }
            }),
        },
        swarm_issue_create: {
          description: `Create an Issue Board row. State lives here, not in chat. ${gatedDesc}`,
          args: schema({ swarm_id: S, issue_id: S, title: S }, ["swarm_id", "issue_id", "title"]),
          execute: async (args) =>
            guard(() => ({
              ok: true,
              issue: openIssues(strArg(args, "swarm_id", "swarmId")).create(strArg(args, "issue_id", "issueId"), strArg(args, "title")),
            })),
        },
        swarm_issue_claim: {
          description: `Claim an issue atomically. Exactly one racer wins; losers get a refusal naming the current owner. ${gatedDesc}`,
          args: schema({ swarm_id: S, issue_id: S, owner: S, thread_id: S }, ["swarm_id", "issue_id", "owner"]),
          execute: async (args) =>
            guard(() => {
              const result = openIssues(strArg(args, "swarm_id", "swarmId")).claim(
                strArg(args, "issue_id", "issueId"),
                strArg(args, "owner"),
                strArg(args, "thread_id") || null,
              )
              return { ok: true, ...result, ...(result.claimed ? {} : { refusal: `already claimed by ${result.owner}` }) }
            }),
        },
        swarm_issue_update: {
          description: `Transition an issue (open -> claimed -> done, or dropped). Invalid transitions are refused. ${gatedDesc}`,
          args: schema({ swarm_id: S, issue_id: S, status: S, owner: S }, ["swarm_id", "issue_id", "status"]),
          execute: async (args) =>
            guard(() => {
              const board = openIssues(strArg(args, "swarm_id", "swarmId"))
              const issueId = strArg(args, "issue_id", "issueId")
              const status = strArg(args, "status")
              const owner = strArg(args, "owner") || undefined
              if (status === "open") return { ok: true, issue: board.release(issueId, owner) }
              if (status !== "claimed" && status !== "done" && status !== "dropped") {
                throw new Error(`invalid issue status: ${status} (expected open|claimed|done|dropped)`)
              }
              return { ok: true, issue: board.updateStatus(issueId, status, owner) }
            }),
        },
        swarm_send_message: {
          description: `Send a swarm message under Capy routing rules: subagents report vertically to their parent only (sibling sends are rejected), crew threads hand off laterally (no_reply opens no reply turn), and Captains peer with Captains. ${gatedDesc}`,
          args: schema(
            { swarm_id: S, from_id: S, from_tier: S, from_tree: S, from_parent: S, to_id: S, to_tier: S, to_tree: S, to_parent: S, body: S, no_reply: B },
            ["swarm_id", "from_id", "from_tier", "from_tree", "to_id", "to_tier", "to_tree", "body"],
          ),
          execute: async (args) =>
            guard(() => {
              const swarmId = strArg(args, "swarm_id", "swarmId")
              const node = (idKey: string, tierKey: string, treeKey: string, parentKey: string): SwarmNode => ({
                id: strArg(args, idKey),
                tier: strArg(args, tierKey) as NodeTier,
                treeId: strArg(args, treeKey),
                parentId: strArg(args, parentKey) || null,
                swarmId,
              })
              const verdict = evaluateSend({
                from: node("from_id", "from_tier", "from_tree", "from_parent"),
                to: node("to_id", "to_tier", "to_tree", "to_parent"),
                body: strArg(args, "body"),
                noReply: boolArg(args, "no_reply") ?? false,
              })
              if (!verdict.allowed) return { ok: false, allowed: false, error: verdict.reason }
              return { ok: true, allowed: true, handoff: verdict.handoff, opensReplyTurn: opensReplyTurn(verdict.handoff) }
            }),
        },
        swarm_ask_list: {
          description: `List typed Asks for a swarm. Decisions route through the Captain as Asks; files stay on Drive and state stays on Issues. ${gatedDesc}`,
          args: schema({ swarm_id: S }, ["swarm_id"]),
          execute: async (args) =>
            guard(() => {
              const state = requireState(strArg(args, "swarm_id", "swarmId"))
              return { ok: true, asks: state.asks }
            }),
        },
        swarm_ask_answer: {
          description: `Answer a swarm Ask. Approving an approval/limit-raise Ask applies its proposed limits and un-parks the fleet. Limit questions are person-only: actor must be "user" to approve a limit raise. ${gatedDesc}`,
          args: schema({ swarm_id: S, ask_id: S, status: S, actor: S, answer: S }, ["swarm_id", "ask_id", "status", "actor"]),
          execute: async (args) =>
            guard(() => {
              const swarmId = strArg(args, "swarm_id", "swarmId")
              const askId = strArg(args, "ask_id", "askId")
              const status = strArg(args, "status")
              if (status !== "approved" && status !== "rejected" && status !== "answered") {
                throw new Error(`invalid ask status: ${status} (expected approved|rejected|answered)`)
              }
              const store = openStore(swarmId)
              const state = requireState(swarmId)
              const ask = state.asks.find((a) => a.id === askId)
              if (!ask) throw new Error(`ask not found: ${askId}`)
              if (status === "approved" && (ask.kind === "limit-raise" || ask.kind === "limit-exhausted")) {
                assertCanRaiseLimit(strArg(args, "actor"))
              }
              const updated = store.answerAsk(askId, status, strArg(args, "answer") || null)
              return { ok: true, ask: updated, state: store.load() }
            }),
        },
        swarm_raise_limit: {
          description: `Open a limit-raise Ask with new proposed totals. The raise applies only when a person approves it (swarm_ask_answer with actor "user"); agents can never raise limits directly. ${gatedDesc}`,
          args: schema({ swarm_id: S, spend_cap_usd: N, crew_memory_gb: N, allowed_models: { type: "array", items: S }, reason: S }, ["swarm_id"]),
          execute: async (args) =>
            guard(() => {
              const swarmId = strArg(args, "swarm_id", "swarmId")
              const state = requireState(swarmId)
              const ask = openStore(swarmId).addAsk({
                kind: "limit-raise",
                title: `Raise limits for ${swarmId}`,
                body: strArg(args, "reason") || null,
                proposedLimits: {
                  spendCapUsd: numArg(args, "spend_cap_usd") ?? state.limits.spendCapUsd,
                  crewMemoryGb: numArg(args, "crew_memory_gb") ?? state.limits.crewMemoryGb,
                  allowedModels: strArrArg(args, "allowed_models") ?? [...state.limits.allowedModels],
                },
              })
              return { ok: true, ask }
            }),
        },
        swarm_verify_prepare: {
          description: `Freeze a blind verification kit from a finding: reproduction + control only, zero finder notes. Also allocates the verifier's fresh worktree and checks the verifier model is a different family than the finder. ${gatedDesc}`,
          args: schema(
            { swarm_id: S, finding_id: S, title: S, finder_model: S, verifier_model: S, verifier_thread: S, reproduction: S, control: S, finder_notes: S },
            ["swarm_id", "finding_id", "title", "finder_model", "verifier_model", "verifier_thread", "reproduction", "control"],
          ),
          execute: async (args) =>
            guard(() => {
              const blind = assertBlindVerifier(strArg(args, "finder_model"), strArg(args, "verifier_model"))
              if (!blind.ok) return { ok: false, error: blind.reason }
              const finding: Finding = {
                id: strArg(args, "finding_id", "findingId"),
                title: strArg(args, "title"),
                finderModel: strArg(args, "finder_model"),
                reproduction: strArg(args, "reproduction"),
                control: strArg(args, "control"),
                finderNotes: strArg(args, "finder_notes"),
              }
              const kit = buildVerificationKit(finding)
              const store = openStore(strArg(args, "swarm_id", "swarmId"))
              const worktrees = new SwarmWorktrees({ projectRoot: projectDir, swarmRoot: store.root })
              const alloc = worktrees.ensureVerifierWorktree(strArg(args, "verifier_thread"))
              return { ok: true, kit, verifierWorktree: alloc.path }
            }),
        },
        swarm_verify_record: {
          description: `Record a blind verification verdict. A finding is verified only when the reproduction succeeds beside a passing negative control, on a second model family. ${gatedDesc}`,
          args: schema(
            { finding_id: S, title: S, finder_model: S, verifier_model: S, reproduction: S, control: S, reproduced: B, control_passed: B },
            ["finding_id", "title", "finder_model", "verifier_model", "reproduction", "control", "reproduced", "control_passed"],
          ),
          execute: async (args) =>
            guard(() => {
              const verdict = recordVerdict({
                finding: {
                  id: strArg(args, "finding_id", "findingId"),
                  title: strArg(args, "title"),
                  finderModel: strArg(args, "finder_model"),
                  reproduction: strArg(args, "reproduction"),
                  control: strArg(args, "control"),
                  finderNotes: "",
                },
                verifierModel: strArg(args, "verifier_model"),
                reproduced: boolArg(args, "reproduced") ?? false,
                controlPassed: boolArg(args, "control_passed") ?? false,
              })
              return { ok: true, verdict }
            }),
        },
        swarm_execute: {
          description: `Codemode execute: run one sandboxed program against the swarm tools shim (tools.status, tools.driveWrite, tools.driveRead, tools.issueCreate, tools.issueClaim). Batch parallel calls with Promise.all and return only the filtered result. ${gatedDesc}`,
          args: schema({ swarm_id: S, code: S }, ["swarm_id", "code"]),
          execute: async (args) =>
            guardAsync(async () => {
              const swarmId = strArg(args, "swarm_id", "swarmId")
              const drive = openDrive(swarmId)
              const issues = openIssues(swarmId)
              const toolsShim = {
                status: async (id: string) => openStore(id).load(),
                driveWrite: async (input: { path: string; content: string; author: string; writeId: string; expectedVersion?: number }) =>
                  drive.write(input),
                driveRead: async (path: string) => drive.read(path),
                issueCreate: async (id: string, title: string) => issues.create(id, title),
                issueClaim: async (id: string, owner: string) => issues.claim(id, owner),
              }
              const result = await executeCodemode({ code: strArg(args, "code"), tools: toolsShim })
              return { ok: true, result }
            }),
        },
        swarm_codemode_batch: {
          description: `Codemode batch: run bounded-parallel swarm calls in one turn with per-call keep-selectors, returning byte counters so the Captain sees compression instead of raw payloads. ${gatedDesc}`,
          args: schema({ swarm_id: S, calls: { type: "array" } }, ["swarm_id", "calls"]),
          execute: async (args) =>
            guardAsync(async () => {
              const swarmId = strArg(args, "swarm_id", "swarmId")
              const calls = (Array.isArray(args["calls"]) ? args["calls"] : []) as unknown as readonly CodemodeCall[]
              const batch = await runCodemodeBatch({
                calls,
                maxParallel: cfg().codemode_max_parallel ?? 16,
                dispatch: async (call) => {
                  const a = call.args as Record<string, string>
                  if (call.name === "status") return openStore(swarmId).load()
                  if (call.name === "drive_read") return openDrive(swarmId).read(a["path"] ?? "")
                  if (call.name === "drive_history") return openDrive(swarmId).history(a["path"] ?? "")
                  if (call.name === "issue_get") return openIssues(swarmId).get(a["issue_id"] ?? "")
                  return { error: `unknown codemode call ${call.name}` }
                },
              })
              return { ok: true, ...batch }
            }),
        },
        swarm_wake_enqueue: {
          description: `Enqueue a worker wake event for the Captain. Non-urgent completions/progress are held briefly and coalesced into one Captain turn; failures, refusals, open Asks, archives, and PR merges wake immediately. Duplicates are deduped. ${gatedDesc}`,
          args: schema({ swarm_id: S, thread_id: S, kind: S, summary: S, at: N }, ["swarm_id", "thread_id", "kind", "summary"]),
          execute: async (args) =>
            guard(() => {
              const kind = strArg(args, "kind") as WakeEventKind
              if (!WAKE_KINDS.includes(kind)) throw new Error(`invalid wake kind: ${String(kind)}`)
              const coalescer = coalescerFor(strArg(args, "swarm_id", "swarmId"))
              const verdict = coalescer.enqueue({
                kind,
                threadId: strArg(args, "thread_id", "threadId"),
                summary: strArg(args, "summary"),
                at: numArg(args, "at") ?? Date.now(),
              })
              return { ok: true, verdict, pending: coalescer.pendingCount() }
            }),
        },
        swarm_wake_flush: {
          description: `Flush held wake events for a swarm: due events (hold elapsed) or all held events. Returns the coalesced batch the Captain should act on. ${gatedDesc}`,
          args: schema({ swarm_id: S, mode: S }, ["swarm_id"]),
          execute: async (args) =>
            guard(() => {
              const coalescer = coalescerFor(strArg(args, "swarm_id", "swarmId"))
              const events = strArg(args, "mode") === "all" ? coalescer.flushAll() : coalescer.flushDue()
              return { ok: true, events, pending: coalescer.pendingCount(), holdMs: coalescer.holdMs }
            }),
        },
        swarm_compact_read: {
          description: `Compact parent read of a worker thread: returns only the header plus the twelve newest messages, with Drive paths collected separately. Pass messages inline, or a Drive path to a JSON document ({title, messages}) written by the worker. ${gatedDesc}`,
          args: schema({ swarm_id: S, drive_path: S, title: S, messages: { type: "array" }, limit: N }, ["swarm_id"]),
          execute: async (args) =>
            guard(() => {
              const swarmId = strArg(args, "swarm_id", "swarmId")
              let title = strArg(args, "title") || swarmId
              let raw: readonly Record<string, unknown>[] = Array.isArray(args["messages"])
                ? (args["messages"] as Record<string, unknown>[])
                : []
              const drivePath = strArg(args, "drive_path")
              if (drivePath) {
                const parsed = JSON.parse(openDrive(swarmId).read(drivePath).content) as Record<string, unknown>
                if (typeof parsed["title"] === "string" && !strArg(args, "title")) title = parsed["title"]
                raw = Array.isArray(parsed["messages"]) ? (parsed["messages"] as Record<string, unknown>[]) : []
              }
              const messages: ThreadMessage[] = raw.map((m) => ({
                role: typeof m["role"] === "string" ? m["role"] : "unknown",
                text: typeof m["text"] === "string" ? m["text"] : "",
                drivePaths: [
                  ...(Array.isArray(m["drivePaths"]) ? (m["drivePaths"] as string[]) : []),
                  ...(Array.isArray(m["drive_paths"]) ? (m["drive_paths"] as string[]) : []),
                ],
              }))
              return { ok: true, ...compactThreadRead({ title, messages, limit: numArg(args, "limit") }) }
            }),
        },
        swarm_cloud_status: {
          description: `Report swarm backend mode. Local mode (default) stores everything under .omo/swarm on this machine and never touches the network. Cloud mode uses the Capy API with the user's credentials (config swarm.cloud_* or CAPY_* env). ${gatedDesc}`,
          args: obj,
          execute: async () =>
            guard(() => {
              const settings = resolveCloudSettings(cfg())
              return {
                ok: true,
                mode: settings.enabled ? "cloud" : "local",
                configured: settings.configured,
                hasApiKey: Boolean(settings.apiKey),
                orgId: settings.orgId,
                captainId: settings.captainId,
              }
            }),
        },
        swarm_cloud_goal_create: {
          description: `Cloud mode only: create a goal on the Capy Captain backend (POST /orgs/:orgId/captains/:captainId/goals). ${gatedDesc}`,
          args: schema({ payload: { type: "object" } }, ["payload"]),
          execute: async (args) =>
            guardAsync(async () => {
              const client = new CapyCloudClient(resolveCloudSettings(cfg()))
              if (!client.settings.configured) {
                return { ok: false, error: "cloud mode is not configured; set swarm.cloud_* config or CAPY_* env" }
              }
              const payload = isRecord(args["payload"]) ? args["payload"] : {}
              return { ok: true, goal: await client.createGoal(payload) }
            }),
        },
        swarm_cloud_goal_list: {
          description: `Cloud mode only: list goals on the Capy Captain backend. ${gatedDesc}`,
          args: obj,
          execute: async () =>
            guardAsync(async () => {
              const client = new CapyCloudClient(resolveCloudSettings(cfg()))
              if (!client.settings.configured) {
                return { ok: false, error: "cloud mode is not configured; set swarm.cloud_* config or CAPY_* env" }
              }
              return { ok: true, goals: await client.listGoals() }
            }),
        },
      }
      return { tools }
    },
  })
}
export const swarm = createSwarmFeature()

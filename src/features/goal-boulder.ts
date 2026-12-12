import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import type { ToolContext, V1ToolDefinition } from "../kernel/host-types.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"

interface GoalRecord {
  id: string; objective: string; status: string; sessionID: string
  createdAt?: string; updatedAt?: string
  [key: string]: unknown
}
interface BoulderRecord { todos: unknown[]; [key: string]: unknown }
const COMPLETED_GOAL_STATUSES = new Set(["complete", "completed", "done", "cancelled", "canceled"])
function isCompletedGoalStatus(status: string): boolean {
  return COMPLETED_GOAL_STATUSES.has(status.toLowerCase())
}
// One resume claim per goal *state*: any objective/status/timestamp change is a
// new state that may resume once; an unchanged state never re-injects.
function goalResumeKey(goal: GoalRecord): string {
  return JSON.stringify([goal.id, goal.status, goal.objective, goal.updatedAt ?? "", goal.createdAt ?? ""])
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
function stringValue(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) { const value = record[key]; if (typeof value === "string" && value.trim().length > 0) return value }
  return undefined
}
function normalizeGoal(raw: unknown, sessionID: string): GoalRecord | undefined {
  if (!isRecord(raw)) return undefined
  const objective = stringValue(raw, "objective", "goal", "title", "text")
  if (!objective) return undefined
  const id = stringValue(raw, "id", "goalId") ?? `goal-${sessionID}`
  const status = stringValue(raw, "status", "state") ?? "active"
  return { ...raw, id, objective, status, sessionID: stringValue(raw, "sessionID") ?? sessionID }
}
function goalResult(record: GoalRecord, sessionID: string): Record<string, unknown> {
  return { ok: true, goal: record, id: record.id, objective: record.objective, status: record.status, sessionID }
}
function toolSessionID(args: Record<string, unknown>, ctx: ToolContext): string | undefined {
  return ctx?.sessionID ?? stringValue(args, "sessionID", "sessionId")
}

export function createGoalFeature(): MicroFeature {
  return defineFeature({
    name: "goal",
    apiVersion: 1,
    claims: { tools: ["create_goal", "update_goal", "get_goal"] },
    init(ctx) {
      // Single claim slot per session (bounded by session count, not goal count).
      const resumeClaimBySession = new Map<string, string>()
      const readGoal = async (sessionID: string): Promise<GoalRecord | undefined> => normalizeGoal(await ctx.storage.get(`goal:${sessionID}`), sessionID)
      const tools: Record<string, V1ToolDefinition> = {
        create_goal: {
          description: "Create (or replace) the active goal for this session.",
          args: { objective: { type: "string" }, id: { type: "string", optional: true }, status: { type: "string", optional: true } },
          async execute(args, toolCtx) {
            const sessionID = toolSessionID(args, toolCtx)
            if (!sessionID) return { ok: false, goal: null, error: "sessionID is required to create a goal" }
            const objective = stringValue(args, "objective", "goal", "title", "text")
            if (!objective) return { ok: false, goal: null, error: "objective is required to create a goal" }
            const existing = await readGoal(sessionID)
            const now = new Date().toISOString()
            const record: GoalRecord = {
              ...(existing ?? {}), objective, sessionID, updatedAt: now,
              id: stringValue(args, "id", "goalId") ?? existing?.id ?? `goal-${sessionID}-${Date.now().toString(36)}`,
              // Replacing a completed goal starts a new active lifecycle unless a status is explicit.
              status: stringValue(args, "status", "state") ?? (existing && !isCompletedGoalStatus(existing.status) ? existing.status : "active"),
              createdAt: typeof existing?.createdAt === "string" ? existing.createdAt : now,
            }
            await ctx.storage.set(`goal:${sessionID}`, record)
            return goalResult(record, sessionID)
          },
        },
        update_goal: {
          description: "Update the active goal for this session (objective and/or status).",
          args: { objective: { type: "string", optional: true }, status: { type: "string", optional: true }, id: { type: "string", optional: true } },
          async execute(args, toolCtx) {
            const sessionID = toolSessionID(args, toolCtx)
            if (!sessionID) return { ok: false, goal: null, error: "sessionID is required to update a goal" }
            const existing = await readGoal(sessionID)
            if (!existing) return { ok: false, goal: null, error: `no goal found for session ${sessionID}` }
            const record: GoalRecord = {
              ...existing, sessionID, updatedAt: new Date().toISOString(),
              id: stringValue(args, "id", "goalId") ?? existing.id,
              objective: stringValue(args, "objective", "goal", "title", "text") ?? existing.objective,
              status: stringValue(args, "status", "state") ?? existing.status,
            }
            await ctx.storage.set(`goal:${sessionID}`, record)
            return goalResult(record, sessionID)
          },
        },
        get_goal: {
          description: "Get the active goal for this session, if any.",
          args: {},
          async execute(args, toolCtx) {
            const sessionID = toolSessionID(args, toolCtx)
            if (!sessionID) return { ok: false, goal: null, error: "sessionID is required to get a goal" }
            const record = await readGoal(sessionID)
            return record ? goalResult(record, sessionID) : { ok: false, goal: null, error: `no goal found for session ${sessionID}` }
          },
        },
      }
      return {
        tools,
        hooks: [
          {
            slot: "event",
            mode: "open",
            handler: async (...args: unknown[]) => {
              const root = isRecord(args[0]) ? args[0] : {}
              const event = isRecord(root["event"]) ? root["event"] : root
              const properties = isRecord(event["properties"]) ? event["properties"] : {}
              if ((stringValue(event, "type") ?? stringValue(root, "type")) !== "session.idle") return
              const sessionID = stringValue(event, "sessionID") ?? stringValue(properties, "sessionID", "id") ?? stringValue(root, "sessionID")
              if (!sessionID) return
              let goal: GoalRecord | undefined
              try {
                goal = await readGoal(sessionID)
              } catch (err) {
                ctx.log("goal: failed to read goal on session.idle", { sessionID, error: err instanceof Error ? err.message : String(err) })
                return
              }
              if (!goal || isCompletedGoalStatus(goal.status)) { resumeClaimBySession.delete(sessionID); return }
              const marker = `goal-resume-${goal.id}`
              const claim = goalResumeKey(goal)
              if (resumeClaimBySession.get(sessionID) === claim) return
              // Claim before dispatching through the gate so concurrent idle
              // events for this goal state collapse to a single injection.
              resumeClaimBySession.set(sessionID, claim)
              const releaseClaim = () => {
                if (resumeClaimBySession.get(sessionID) === claim) resumeClaimBySession.delete(sessionID)
              }
              const text = `Goal resume (${goal.id}, status=${goal.status}): ${goal.objective}\nContinue the active goal above and verify it before finishing.`
              try {
                const result = await ctx.injector.inject({ sessionID, role: "user", text, marker, source: "goal" })
                ctx.log(`goal: idle resume injection ${result.status}`, { sessionID, goalId: goal.id, status: result.status, restored: result.restored ?? false })
                // Only a dispatched (or gate-deduped) resume consumes the claim.
                // failed/skipped-active never reached the session, so the next
                // idle event may retry this same goal state exactly once more.
                if (result.status === "failed" || result.status === "skipped-active") releaseClaim()
              } catch (err) {
                releaseClaim()
                const error = err instanceof Error ? err.message : String(err)
                ctx.log("goal: idle resume injection failed; goal state retained for a later retry", { sessionID, goalId: goal.id, error })
              }
            },
          },
        ],
      }
    },
  })
}

function boulderFilePath(ctx: FeatureContext): string {
  const projectDir = ctx.paths?.projectDir ?? ctx.location?.directory ?? process.cwd()
  return join(projectDir, ".omo", "boulder.json")
}
function errorCode(err: unknown): string | undefined {
  return isRecord(err) && typeof err["code"] === "string" ? err["code"] : undefined
}
let boulderTempCounter = 0
// Atomic replace: write a unique temp file in the same directory, then rename
// over boulder.json so readers only ever see the old or the new complete file.
async function writeBoulder(ctx: FeatureContext, record: BoulderRecord): Promise<string> {
  const path = boulderFilePath(ctx)
  const dir = dirname(path)
  await mkdir(dir, { recursive: true })
  const tempPath = join(dir, `.boulder.json.${process.pid}.${boulderTempCounter++}.${randomUUID()}.tmp`)
  try {
    await writeFile(tempPath, `${JSON.stringify(record, null, 2)}\n`, "utf8")
    await rename(tempPath, path)
  } catch (err) {
    await rm(tempPath, { force: true }).catch(() => undefined)
    throw err
  }
  return path
}
async function readBoulder(ctx: FeatureContext): Promise<{ path: string; record: BoulderRecord }> {
  const path = boulderFilePath(ctx)
  await mkdir(dirname(path), { recursive: true })
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"))
    if (isRecord(parsed)) return { path, record: { ...parsed, todos: Array.isArray(parsed["todos"]) ? (parsed["todos"] as unknown[]) : [] } }
    ctx.log("boulder: boulder.json is not a JSON object; resetting to an empty todo list", { path })
  } catch (err) {
    if (errorCode(err) !== "ENOENT" && !(err instanceof SyntaxError)) throw err
    if (err instanceof SyntaxError) ctx.log("boulder: boulder.json is invalid JSON; resetting to an empty todo list", { path })
  }
  const record: BoulderRecord = { todos: [] }
  await writeBoulder(ctx, record)
  return { path, record }
}

export function createBoulderFeature(): MicroFeature {
  return defineFeature({
    name: "boulder",
    apiVersion: 1,
    claims: { tools: ["boulder_status", "boulder_set_todos"] },
    init(ctx) {
      // Serialize read-modify-write cycles within this instance so concurrent
      // tool calls cannot interleave reads/writes or lose an update.
      let tail: Promise<void> = Promise.resolve()
      const enqueueBoulder = <T>(operation: () => Promise<T>): Promise<T> => {
        const run = tail.then(operation, operation)
        tail = run.then(() => undefined, () => undefined)
        return run
      }
      const tools: Record<string, V1ToolDefinition> = {
        boulder_status: {
          description: "Read boulder state from <project>/.omo/boulder.json (created with an empty todo list when missing).",
          args: {},
          async execute() {
            return enqueueBoulder(async () => {
              const { path, record } = await readBoulder(ctx)
              return { ok: true, path, boulder: record, todos: record.todos, count: record.todos.length }
            })
          },
        },
        boulder_set_todos: {
          description: "Replace the todo list in <project>/.omo/boulder.json.",
          args: { todos: { type: "array" } },
          async execute(args) {
            const todos = args["todos"] ?? args["items"]
            if (!Array.isArray(todos)) return { ok: false, error: "todos must be an array", todos: null }
            return enqueueBoulder(async () => {
              const { record: existing } = await readBoulder(ctx)
              const record: BoulderRecord = { ...existing, todos }
              const path = await writeBoulder(ctx, record)
              return { ok: true, path, boulder: record, todos: record.todos, count: record.todos.length }
            })
          },
        },
      }
      return { tools }
    },
  })
}

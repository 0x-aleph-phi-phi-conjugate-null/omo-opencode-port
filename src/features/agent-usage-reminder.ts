import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { applyToolOutputText, toolOutputText } from "../kernel/tool-output-text.ts"
import { agentConfigKey } from "./no-sisyphus-gpt.ts"

// Agent usage reminder (upstream hooks/agent-usage-reminder): search/fetch
// tools called directly by an orchestrator agent get one reminder appended
// to the tool output suggesting parallel delegation instead — at most 3
// times per session, and never again after the session delegates once.
// Subagents are exempt (they are the delegation targets). Ported 2026-12-18
// incl. the mutation-scoping line (upstream 06df513974). State persists via
// kernel storage when available, with an in-memory map as the floor.

export const AGENT_USAGE_TARGET_TOOLS: ReadonlySet<string> = new Set([
  "grep",
  "safe_grep",
  "glob",
  "safe_glob",
  "webfetch",
  "context7_resolve-library-id",
  "context7_query-docs",
  "websearch_web_search_exa",
  "grep_app_searchgithub",
])

export const AGENT_USAGE_AGENT_TOOLS: ReadonlySet<string> = new Set(["task", "call_omo_agent"])

const ORCHESTRATOR_AGENTS: ReadonlySet<string> = new Set([
  "sisyphus",
  "sisyphus-junior",
  "atlas",
  "hephaestus",
  "prometheus",
])

export const AGENT_USAGE_REMINDER_MESSAGE = `
[Agent Usage Reminder]

You called a search/fetch tool directly without leveraging specialized agents.

RECOMMENDED: Use task with explore/librarian agents for better results:

\`\`\`
// Parallel read-only exploration - fire independent agents simultaneously
task(subagent_type="explore", load_skills=[], prompt="Find all files matching pattern X")
task(subagent_type="explore", load_skills=[], prompt="Search for implementation of Y")
task(subagent_type="librarian", load_skills=[], prompt="Lookup documentation for Z")

// Then continue your work while they run in background
// System will notify you when each completes
\`\`\`

WHY:
- Agents can perform deeper, more thorough searches
- Independent read-only background tasks can run in parallel, saving time
- Specialized agents have domain expertise
- Reduces context window usage in main session

Prefer parallel task calls for independent read-only exploration.
For mutation-capable work, serialize write agents unless each agent has an isolated worktree/branch and clearly scoped ownership.
`

const MAX_REMINDERS = 3

interface ReminderState {
  agentUsed: boolean
  reminderCount: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function strField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === "string" && value.length > 0 ? value : undefined
}

export function createAgentUsageReminderFeature(): MicroFeature {
  return defineFeature({
    name: "agent-usage-reminder",
    apiVersion: 1,
    init(ctx: FeatureContext) {
      const states = new Map<string, ReminderState>()
      const sessionAgents = new Map<string, string>()
      const storageKey = (sessionID: string) => `agent-usage-reminder:${sessionID}`

      const loadState = async (sessionID: string): Promise<ReminderState> => {
        const cached = states.get(sessionID)
        if (cached) return cached
        let state: ReminderState = { agentUsed: false, reminderCount: 0 }
        if (ctx.storage) {
          try {
            const stored = await ctx.storage.get(storageKey(sessionID))
            if (isRecord(stored)) {
              state = {
                agentUsed: stored["agentUsed"] === true,
                reminderCount:
                  typeof stored["reminderCount"] === "number" ? stored["reminderCount"] : 0,
              }
            }
          } catch {
            // in-memory floor stands
          }
        }
        states.set(sessionID, state)
        return state
      }

      const saveState = async (sessionID: string, state: ReminderState): Promise<void> => {
        states.set(sessionID, state)
        if (ctx.storage) {
          try {
            await ctx.storage.set(storageKey(sessionID), { ...state })
          } catch {
            // in-memory floor stands
          }
        }
      }

      return {
        hooks: [
          {
            slot: "prompt.admission",
            mode: "open",
            handler: async (...args: unknown[]) => {
              const input = isRecord(args[0]) ? args[0] : {}
              const output = isRecord(args[1]) ? args[1] : undefined
              const sessionID = strField(input, "sessionID")
              const message = output && isRecord(output["message"]) ? output["message"] : undefined
              const agent =
                strField(input, "agent") ?? (message ? strField(message, "agent") : undefined)
              if (sessionID && agent) sessionAgents.set(sessionID, agent)
            },
          },
          {
            slot: "tool.after",
            mode: "open",
            handler: async (...args: unknown[]) => {
              const input = isRecord(args[0]) ? args[0] : {}
              const output = isRecord(args[1]) ? args[1] : undefined
              const tool = strField(input, "tool")
              const sessionID = strField(input, "sessionID")
              if (!tool || !sessionID || !output) return

              const agent =
                strField(input, "agent") ?? sessionAgents.get(sessionID)
              if (agent && !ORCHESTRATOR_AGENTS.has(agentConfigKey(agent))) return

              const toolLower = tool.toLowerCase()
              if (AGENT_USAGE_AGENT_TOOLS.has(toolLower)) {
                const state = await loadState(sessionID)
                state.agentUsed = true
                await saveState(sessionID, state)
                return
              }
              if (!AGENT_USAGE_TARGET_TOOLS.has(toolLower)) return

              const state = await loadState(sessionID)
              if (state.agentUsed || state.reminderCount >= MAX_REMINDERS) return

              applyToolOutputText(output, toolOutputText(output["output"]) + AGENT_USAGE_REMINDER_MESSAGE)
              state.reminderCount += 1
              await saveState(sessionID, state)
            },
          },
        ],
      }
    },
  })
}

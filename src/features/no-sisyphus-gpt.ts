import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"

// no-sisyphus-gpt guard (upstream hooks/no-sisyphus-gpt): Sisyphus has no
// native prompt for older GPT models, so a Sisyphus session on one is
// redirected to Hephaestus with an error toast; on a GPT-native model
// (GPT-5.4+, every GPT-6) the message variant is pinned instead of left to
// the host default. Ported 2026-12-18 (upstream #17078: GPT-6 named native,
// astra-ultrafast pinned). The upstream fallback-chain variant lookup is
// mirrored for the current sisyphus chain (gpt-5.6-sol -> "medium"); the
// hardcoded family pins (gpt-5.5 -> "medium", gpt-6 -> "high") run first,
// exactly as upstream.

const TOAST_TITLE = "NEVER Use Sisyphus with GPT"
const TOAST_MESSAGE = [
  "Sisyphus works best with Claude Opus, and works fine with Kimi/GLM models.",
  "Do NOT use Sisyphus with older GPT models. GPT-5.4 and newer, including every GPT-6 model, have GPT-native prompt support.",
  "For other GPT models, always use Hephaestus.",
].join("\n")
const HEPHAESTUS_UNAVAILABLE_TOAST_MESSAGE = [
  "Sisyphus is running with a GPT model it has no native prompt for.",
  "Hephaestus is not available in this session (disabled, or its configured model is not a supported GPT model), so the agent was not switched.",
  "Use a Claude, Kimi, or GLM model for Sisyphus, or enable Hephaestus with a supported GPT model.",
].join("\n")

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function strField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === "string" && value.length > 0 ? value : undefined
}

/** Model name portion for family matching: after the last "/", lowercased. */
export function extractModelName(model: string): string {
  const last = model.slice(model.lastIndexOf("/") + 1)
  return last.toLowerCase()
}

export function isGptModel(model: string): boolean {
  return extractModelName(model).includes("gpt")
}

export function isGpt55Model(model: string): boolean {
  const name = extractModelName(model)
  return name.includes("gpt-5.5") || name.includes("gpt-5-5")
}

export function isGpt6Model(model: string): boolean {
  return extractModelName(model).includes("gpt-6")
}

const GPT_NATIVE_SISYPHUS_RE = /gpt-5[.-](?:(?:3[.-])?codex|[4-9]|\d{2,})/i

export function isGptNativeSisyphusModel(model: string): boolean {
  return GPT_NATIVE_SISYPHUS_RE.test(extractModelName(model))
}

// Sisyphus fallback-chain GPT entries at origin/dev (model-core
// agent-model-requirements): provider+model exact match first, then
// model-only — the same lookup order upstream applies after its pins.
const SISYPHUS_GPT_CHAIN: ReadonlyArray<{
  providers: readonly string[]
  model: string
  variant: string
}> = [
  {
    providers: ["openai", "chatgpt-subscription", "github-copilot", "opencode"],
    model: "gpt-5.6-sol",
    variant: "medium",
  },
]

export function nativeSisyphusGptVariant(model: {
  providerID: string
  modelID: string
}): string | undefined {
  if (isGpt55Model(model.modelID)) return "medium"
  if (isGpt6Model(model.modelID)) return "high"
  const exact = SISYPHUS_GPT_CHAIN.find(
    (entry) => entry.providers.includes(model.providerID) && entry.model === model.modelID,
  )
  if (exact) return exact.variant
  return SISYPHUS_GPT_CHAIN.find((entry) => entry.model === model.modelID)?.variant
}

/** Config-key form of an agent name: lowercase, cut at the first separator. */
export function agentConfigKey(name: string): string {
  const lower = name.trim().toLowerCase()
  const cut = lower.search(/[^a-z0-9-]/)
  return cut >= 0 ? lower.slice(0, cut) : lower
}

interface ChatModel {
  providerID: string
  modelID: string
}

function modelOf(input: Record<string, unknown>): ChatModel | undefined {
  const model = input["model"]
  if (!isRecord(model)) return undefined
  const modelID = strField(model, "modelID") ?? strField(model, "id")
  if (!modelID) return undefined
  return { providerID: strField(model, "providerID") ?? "", modelID }
}

export interface NoSisyphusGptDeps {
  /** Test seam: override Hephaestus registration. Default: host config capture. */
  hephaestusRegistered?: () => boolean
}

export function createNoSisyphusGptFeature(
  deps: NoSisyphusGptDeps = {},
): MicroFeature {
  return defineFeature({
    name: "no-sisyphus-gpt",
    apiVersion: 1,
    init(ctx: FeatureContext) {
      const sessionAgents = new Map<string, string>()
      // Agent names seen in host config (contributions slot == V1 config
      // hook). null until the host config passes through: registration is
      // then assumed, matching upstream's always-available registry.
      let registeredAgents: Set<string> | null = null

      const hephaestusRegistered = (): boolean => {
        if (deps.hephaestusRegistered) return deps.hephaestusRegistered()
        if (registeredAgents === null) return true
        return registeredAgents.has("hephaestus")
      }

      const showToast = (sessionID: string, message: string): void => {
        const tui = isRecord(ctx.client) ? ctx.client["tui"] : undefined
        const show = isRecord(tui) ? tui["showToast"] : undefined
        if (typeof show !== "function") return
        try {
          const result = (show as (input: unknown) => unknown).call(tui, {
            body: { title: TOAST_TITLE, message, variant: "error", duration: 10000 },
          })
          if (result && typeof (result as { catch?: unknown }).catch === "function") {
            ;(result as Promise<unknown>).catch((error: unknown) => {
              ctx.log("[no-sisyphus-gpt] Failed to show toast", {
                sessionID,
                error: error instanceof Error ? error.message : String(error),
              })
            })
          }
        } catch (error) {
          ctx.log("[no-sisyphus-gpt] Failed to show toast", {
            sessionID,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }

      return {
        hooks: [
          {
            slot: "contributions",
            mode: "open",
            handler: async (...args: unknown[]) => {
              for (const arg of args) {
                if (!isRecord(arg)) continue
                const agent = arg["agent"]
                if (isRecord(agent)) {
                  registeredAgents = new Set(Object.keys(agent).map(agentConfigKey))
                  return
                }
              }
            },
          },
          {
            slot: "prompt.admission",
            mode: "open",
            handler: async (...args: unknown[]) => {
              const input = isRecord(args[0]) ? args[0] : {}
              const output = isRecord(args[1]) ? args[1] : undefined
              const sessionID = strField(input, "sessionID") ?? ""
              const message = output && isRecord(output["message"]) ? output["message"] : undefined
              const rawAgent =
                strField(input, "agent") ??
                (sessionID ? sessionAgents.get(sessionID) : undefined) ??
                (message ? strField(message, "agent") : undefined) ??
                ""
              const agentKey = agentConfigKey(rawAgent)
              const model = modelOf(input)
              const modelID = model?.modelID

              if (
                agentKey === "sisyphus" &&
                model &&
                modelID &&
                (isGptNativeSisyphusModel(modelID) || isGpt6Model(modelID)) &&
                message &&
                message["variant"] === undefined
              ) {
                const variant = nativeSisyphusGptVariant(model)
                if (variant !== undefined) message["variant"] = variant
              }

              if (
                agentKey === "sisyphus" &&
                modelID &&
                isGptModel(modelID) &&
                !isGptNativeSisyphusModel(modelID) &&
                !isGpt6Model(modelID)
              ) {
                if (!hephaestusRegistered()) {
                  showToast(sessionID, HEPHAESTUS_UNAVAILABLE_TOAST_MESSAGE)
                  ctx.log(
                    "[no-sisyphus-gpt] Hephaestus is not registered; keeping Sisyphus instead of redirecting",
                    { sessionID, modelID },
                  )
                  return
                }
                showToast(sessionID, TOAST_MESSAGE)
                input["agent"] = "hephaestus"
                if (message) message["agent"] = "hephaestus"
                if (sessionID) sessionAgents.set(sessionID, "hephaestus")
                return
              }

              if (sessionID && rawAgent) sessionAgents.set(sessionID, rawAgent)
            },
          },
        ],
      }
    },
  })
}

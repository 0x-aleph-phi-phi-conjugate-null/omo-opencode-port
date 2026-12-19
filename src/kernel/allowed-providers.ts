// task.allowedProviders delegation allowlist (upstream omo#10378), mirrored
// from omo-config-core semantics so the port enforces the same fail-closed
// rule without a runtime dependency on the core package: unset keeps today's
// routing; set (even malformed or empty), a delegated child may run only on a
// model whose provider — the text before the first "/" of
// "provider/model[:level]" — is listed. A gateway-style id such as
// "opengateway/deepseek/x" routes to "opengateway", never to "deepseek".

export const ALLOWED_PROVIDERS_SETTING = "task.allowedProviders"

/** The provider a `provider/model[:level]` reference routes to; "" when it names none. */
export function modelProvider(model: string): string {
  const slash = model.indexOf("/")
  return slash <= 0 ? "" : model.slice(0, slash).trim()
}

/** The provider `model` routes to when the allowlist keeps it out ("" for a model naming none); undefined when allowed or unset. */
export function disallowedProvider(
  model: string,
  allowed: readonly string[] | undefined,
): string | undefined {
  if (allowed === undefined) return undefined
  const provider = modelProvider(model)
  return provider !== "" && allowed.some((entry) => entry.trim() === provider)
    ? undefined
    : provider
}

export function isProviderAllowed(
  model: string,
  allowed: readonly string[] | undefined,
): boolean {
  return disallowedProvider(model, allowed) === undefined
}

/** The refusal a caller reports: the disallowed provider, the model and the setting, with what the setting allows. */
export function allowedProvidersRefusal(
  model: string,
  allowed: readonly string[],
): string {
  const provider = modelProvider(model)
  const listed = allowed.length === 0 ? "no provider" : allowed.map((entry) => `"${entry}"`).join(", ")
  if (model === "")
    return `This task resolved no explicit model, so ${ALLOWED_PROVIDERS_SETTING} in omo.json (allowing ${listed}) cannot prove its provider; the task was refused.`
  return provider === ""
    ? `Model "${model}" names no provider, so ${ALLOWED_PROVIDERS_SETTING} in omo.json (allowing ${listed}) refuses it.`
    : `Provider "${provider}" (model "${model}") is not in ${ALLOWED_PROVIDERS_SETTING} in omo.json (allowing ${listed}); the task was refused.`
}

/**
 * Parse a raw `task.allowedProviders` value. Absent (undefined) stays unset.
 * Anything present but malformed (not an array of strings) fails closed to
 * an empty allowlist that permits no provider, matching the loader rule
 * that layers only ever narrow the list.
 */
export function parseAllowedProviders(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const entry of value) {
    if (typeof entry !== "string") return []
    const trimmed = entry.trim()
    if (trimmed) out.push(trimmed)
  }
  return out
}

function taskBlock(record: unknown): Record<string, unknown> | undefined {
  if (!record || typeof record !== "object" || Array.isArray(record)) return undefined
  const task = (record as Record<string, unknown>)["task"]
  return task && typeof task === "object" && !Array.isArray(task)
    ? (task as Record<string, unknown>)
    : undefined
}

/**
 * Read the setting from plugin options first, then a config record. Both are
 * the port's option channels for the durable omo.json `task` block.
 */
export function readAllowedProvidersFrom(
  options: unknown,
  config?: unknown,
): readonly string[] | undefined {
  const fromOptions = taskBlock(options)?.["allowedProviders"]
  if (fromOptions !== undefined) return parseAllowedProviders(fromOptions)
  const fromConfig = taskBlock(config)?.["allowedProviders"]
  if (fromConfig !== undefined) return parseAllowedProviders(fromConfig)
  return undefined
}

/** Layers only narrow: intersection of two set lists; an unset layer defers to the other. */
export function narrowAllowedProviders(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): readonly string[] | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return a.filter((entry) => b.includes(entry))
}

/** Chain entries (`provider/model` strings) whose provider is listed. */
export function allowedChainEntries(
  chain: readonly string[],
  allowed: readonly string[] | undefined,
): string[] {
  if (allowed === undefined) return [...chain]
  return chain.filter((entry) => isProviderAllowed(entry, allowed))
}

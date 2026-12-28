import type { HostClient } from "./host-types.ts"
import type { PromptGatePort } from "./micro-feature.ts"

export interface PromptGateResult {
  status: "dispatched" | "skipped-active" | "skipped-duplicate" | "failed"
  restored?: boolean
  error?: string
}

// Single sanctioned injection route (ARCH §8.1 / PLAN D6). Raw session.prompt*
// calls anywhere else fail the AST audit test. Semantics: reserve per session
// before dispatch, skip when a turn is active, dedupe by marker, restore
// optimistic caller state on skip/failure (caller-observable via `restored`).
export class PromptGate implements PromptGatePort {
  private readonly reserved = new Set<string>()
  private readonly seenMarkers = new Set<string>()
  private readonly active = new Set<string>()
  private holdUntil = new Map<string, number>()

  constructor(
    private readonly client: HostClient,
    private readonly opts: { postDispatchHoldMs?: number; now?: () => number } = {},
  ) {}

  setActive(sessionID: string, active: boolean): void {
    if (active) this.active.add(sessionID)
    else this.active.delete(sessionID)
  }

  async isActive(sessionID: string): Promise<boolean> {
    if (this.active.has(sessionID)) return true
    const hold = this.opts.postDispatchHoldMs ?? 1500
    const until = this.holdUntil.get(sessionID) ?? 0
    const now = (this.opts.now ?? Date.now)()
    return until > now && hold > 0
  }

  async inject(input: {
    sessionID: string
    role?: "system" | "user"
    text: string
    marker?: string
    source: string
  }): Promise<PromptGateResult> {
    const markerKey = input.marker ? `${input.sessionID}:${input.marker}` : undefined
    if (markerKey && this.seenMarkers.has(markerKey)) {
      return { status: "skipped-duplicate", restored: true }
    }
    if (this.reserved.has(input.sessionID)) {
      return { status: "skipped-duplicate", restored: true }
    }
    this.reserved.add(input.sessionID)
    try {
      if (await this.isActive(input.sessionID)) {
        return { status: "skipped-active", restored: true }
      }
      if (markerKey) this.seenMarkers.add(markerKey)
      if (process.env.OMO_PORT_DEBUG === "1") process.stderr.write(`[omo-gate] dispatch session=${input.sessionID} marker=${input.marker ?? "-"} len=${input.text.length}\n`)
      await this.client.session.promptAsync({
        path: { id: input.sessionID },
        body: {
          noReply: true,
          parts: [{ type: "text", text: input.text }],
          ...(input.role === "system" ? { system: input.text } : {}),
        },
      })
      const hold = this.opts.postDispatchHoldMs ?? 1500
      this.holdUntil.set(input.sessionID, (this.opts.now ?? Date.now)() + hold)
      return { status: "dispatched" }
    } catch (err) {
      if (markerKey) this.seenMarkers.delete(markerKey)
      return {
        status: "failed",
        restored: true,
        error: err instanceof Error ? err.message : String(err),
      }
    } finally {
      this.reserved.delete(input.sessionID)
    }
  }

  /**
   * Sanctioned child-session prompt (delegation): creates a NEW session
   * owned by the caller and runs one synchronous prompt in it. This is not
   * injection into a live parent session (that stays inject() above); the
   * new session has no other driver, so direct prompt here is safe.
   */
  async createAndPromptChild(input: {
    title?: string
    metadata?: Record<string, unknown>
    text: string
    signal?: AbortSignal
    /** Optional pinned model for the child. Wire shape matches the v2 adapter modelRefOf. */
    model?: { providerID?: string; modelID: string }
  }): Promise<unknown> {
    if (typeof this.client.session.create !== "function") {
      throw new Error("hermes_delegation_host_create_missing: host client session.create is unavailable")
    }
    // v2-adapter modelRefOf shape: {providerID?, id}. The create body carries
    // it on V2 hosts (session.create forwards body.model); the prompt body
    // carries it on V1 hosts. Both rides are pinned to the same child.
    const modelBody =
      input.model !== undefined
        ? { ...(input.model.providerID !== undefined && input.model.providerID !== "" ? { providerID: input.model.providerID } : {}), id: input.model.modelID }
        : undefined
    const created = await this.client.session.create({
      body: {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
        ...(modelBody !== undefined ? { model: modelBody } : {}),
      },
    })
    const root = (created !== null && typeof created === "object" && !Array.isArray(created) ? created : {}) as Record<string, unknown>
    const data = (root["data"] !== null && typeof root["data"] === "object" && !Array.isArray(root["data"]) ? root["data"] : {}) as Record<string, unknown>
    const idRaw = root["id"] ?? root["sessionID"] ?? root["sessionId"] ?? data["id"] ?? data["sessionID"] ?? data["sessionId"]
    if (typeof idRaw !== "string" || idRaw === "") {
      throw new Error("hermes_delegation_child_create_failed: host session.create returned no session id")
    }
    const onAbort = (): void => {
      void this.client.session.abort({ path: { id: idRaw } }).catch(() => undefined)
    }
    if (input.signal) {
      if (input.signal.aborted) onAbort()
      else input.signal.addEventListener("abort", onAbort, { once: true })
    }
    try {
      return await this.client.session.prompt({
        path: { id: idRaw },
        body: {
          parts: [{ type: "text", text: input.text }],
          ...(modelBody !== undefined ? { model: modelBody } : {}),
        },
      })
    } finally {
      input.signal?.removeEventListener("abort", onAbort)
    }
  }
}

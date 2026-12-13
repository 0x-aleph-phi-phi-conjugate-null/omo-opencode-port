/** @jsxImportSource @opentui/solid */
import { Show, createSignal } from "solid-js"
import type { JSX } from "solid-js"
import { Plugin } from "@opencode/plugin/tui"
import { canonicalAgentDir } from "../kernel/paths.ts"
import {
  listPageArtifacts,
  pagesDirForAgentDir,
  parsePageSpec,
  watchPageArtifacts,
  type PageSpec,
} from "./artifact-store.ts"
import { AppBottomStatus, PageRoute, PromptGlow, SidebarPage } from "./components.tsx"
import {
  GLOW_KEY_CHARS,
  KeyMirror,
  detectKeywordGlow,
  promptTextFromRef,
  promptTextFromSlotProps,
  type KeywordGlow,
} from "./glow.ts"

export {
  chartToTextLines,
  defaultPagesDir,
  latestPageArtifact,
  listPageArtifacts,
  pagesDirForAgentDir,
  parsePageSpec,
  specToTextLines,
  tableToTextLines,
  watchPageArtifacts,
} from "./artifact-store.ts"
export { AppBottomStatus, PageRoute, PromptGlow, SidebarPage } from "./components.tsx"
export type { PageChartSpec, PageSpec, PageTableSpec } from "./artifact-store.ts"
export {
  DEFAULT_GLOW_BORDER_COLOR,
  GLOW_COLORS,
  GLOW_LABELS,
  GLOW_PRIORITY,
  detectGlowModes,
  detectKeywordGlow,
  glowBadgeFor,
  glowBorderFor,
  glowBoxPropsFor,
  glowBoxPropsForGlow,
  glowForMode,
  promptTextFromRef,
  promptTextFromSlotProps,
} from "./glow.ts"
export type { GlowBoxProps, GlowMode, KeywordGlow } from "./glow.ts"

// Structural (minimal) view of the host TuiPluginApi. Only the surfaces this
// widget uses are declared, every one is accessed through optional chaining
// inside try/catch, and setup must never throw into the host TUI.

export interface TuiSlotPluginLike {
  slots: Record<string, (ctx?: unknown, props?: unknown) => unknown>
}

export interface TuiRouteDefinitionLike {
  name: string
  render: (input?: { params?: Record<string, unknown> }) => unknown
}

export interface TuiCommandLike {
  title: string
  value: string
  description?: string
  category?: string
  onSelect?: () => void | Promise<void>
  [key: string]: unknown
}

export interface TuiPluginApiLike {
  ui?: {
    Prompt?: unknown
    [key: string]: unknown
  }
  slots?: {
    register: (plugin: TuiSlotPluginLike) => unknown
  }
  route?: {
    register: (routes: TuiRouteDefinitionLike[]) => unknown
    navigate?: (name: string, params?: Record<string, unknown>) => void
    current?: unknown
  }
  command?: {
    register: (cb: () => TuiCommandLike[]) => unknown
  }
  keymap?: {
    registerLayer?: (layer: Record<string, unknown>) => unknown
    dispatchCommand?: (name: string) => unknown
  }
  lifecycle?: {
    onDispose: (fn: () => void | Promise<void>) => unknown
    signal?: AbortSignal
  }
  [key: string]: unknown
}

export interface RegisterTuiWidgetOptions {
  pagesDir?: string
  agentDir?: string
  debounceMs?: number
  initialSpecs?: PageSpec[]
}

export interface TuiWidgetHandle {
  pagesDir: string
  latest(): PageSpec | null
  specs(): PageSpec[]
  /** Current keyword glow for the prompt draft, or null for plain text. */
  promptGlow(): KeywordGlow | null
  /** Feed a prompt-draft observation into the glow tracker (poll-free). */
  observePromptText(text: string): void
  close(): void
  dispose(): void
}

export const TUI_PLUGIN_ID = "omo-opencode-port-tui"
export const TUI_ROUTE_NAME = "omo-page"
export const TUI_COMMAND_TITLE = "OMO: open page"
export const TUI_COMMAND_VALUE = "omo.open-page"
export const TUI_PANEL_NAME = "omo.page"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// --- Keyword prompt glow ----------------------------------------------------
// The host exposes no prompt-text change subscription: TuiPromptRef is a
// plain `{ focused, current, set, reset, blur, focus, submit }` object
// (@opencode-ai/plugin tui.d.ts:141-149, draft at current.input :128-129)
// and TuiPromptProps has no onChange. Glow updates are therefore poll-free
// and event-driven only: (1) when we render the host Prompt ourselves we
// wrap its ref callback (capture + forward) and its onSubmit (forward, then
// clear); (2) whenever the host re-invokes the session_prompt slot renderer
// we re-read any draft carried on the slot props or the captured ref. When
// the host instead mounts its own prompt as slot children we cannot wrap
// its ref/onSubmit — the glow then refreshes only on slot re-render.

interface GlowTracker {
  get(): KeywordGlow | null
  getText(): string
  observeText(text: unknown): void
  observeSlotProps(props: unknown): void
  observePromptRef(ref: unknown): void
  refreshFromCapturedRef(): void
  clear(): void
  dispose(): void
  wrapRef(hostRef: unknown): (ref: unknown) => void
  wrapSubmit(hostOnSubmit: unknown): () => void
}

function createGlowTracker(): GlowTracker {
  let disposed = false
  let textValue = ""
  let capturedRef: unknown
  let signalGet: (() => string) | undefined
  let signalSet: ((text: string) => void) | undefined
  try {
    const [get, set] = createSignal<string>("")
    signalGet = get
    signalSet = (text) => {
      set(text)
    }
  } catch {
    signalGet = undefined
    signalSet = undefined
  }
  const setText = (text: string): void => {
    textValue = text
    try {
      signalSet?.(text)
    } catch {
      // Plain-value fallback still serves non-reactive renderers.
    }
  }
  const tracker: GlowTracker = {
    get(): KeywordGlow | null {
      try {
        if (signalGet) return detectKeywordGlow(signalGet())
      } catch {
        // Fall through to the plain value below.
      }
      return detectKeywordGlow(textValue)
    },
    getText(): string {
      try {
        if (signalGet) return signalGet()
      } catch {
        // Fall through to the plain value below.
      }
      return textValue
    },
    observeText(text: unknown): void {
      if (disposed || typeof text !== "string") return
      setText(text)
    },
    observeSlotProps(props: unknown): void {
      if (disposed || !isRecord(props)) return
      const hasShape =
        "text" in props || "input" in props || "prompt" in props || "current" in props
      const text = promptTextFromSlotProps(props)
      if (text.length > 0) setText(text)
      else if (hasShape) setText(text)
    },
    observePromptRef(ref: unknown): void {
      if (disposed) return
      if (ref !== undefined && ref !== null) capturedRef = ref
      else capturedRef = undefined
      try {
        setText(promptTextFromRef(ref))
      } catch {
        // Unreadable ref shape: keep the last known draft.
      }
    },
    refreshFromCapturedRef(): void {
      if (disposed || capturedRef === undefined) return
      try {
        setText(promptTextFromRef(capturedRef))
      } catch {
        // Unreadable ref shape: keep the last known draft.
      }
    },
    clear(): void {
      capturedRef = undefined
      setText("")
    },
    dispose(): void {
      disposed = true
      capturedRef = undefined
      setText("")
    },
    wrapRef(hostRef: unknown): (ref: unknown) => void {
      return (ref: unknown) => {
        try {
          tracker.observePromptRef(ref)
        } catch {
          // Capture is best-effort; forwarding below uses the real ref.
        }
        try {
          if (typeof hostRef === "function") (hostRef as (value: unknown) => void)(ref)
        } catch {
          // Host ref forwarding is best-effort.
        }
      }
    },
    wrapSubmit(hostOnSubmit: unknown): () => void {
      return () => {
        try {
          if (typeof hostOnSubmit === "function") (hostOnSubmit as () => void)()
        } catch {
          // Host submit forwarding is best-effort; glow still clears below.
        }
        try {
          tracker.clear()
        } catch {
          // Clearing is best-effort.
        }
      }
    },
  }
  return tracker
}

type HostPromptComponent = (props: Record<string, unknown>) => JSX.Element

function resolveHostPromptComponent(value: unknown): HostPromptComponent | undefined {
  try {
    return typeof value === "function" ? (value as HostPromptComponent) : undefined
  } catch {
    return undefined
  }
}

function hostPromptFromContext(ctx: unknown): HostPromptComponent | undefined {
  try {
    if (!isRecord(ctx)) return undefined
    const fromUi = resolveHostPromptComponent(isRecord(ctx["ui"]) ? ctx["ui"]["Prompt"] : undefined)
    if (fromUi) return fromUi
    return resolveHostPromptComponent(ctx["Prompt"])
  } catch {
    return undefined
  }
}

function hasSlotDraftShape(props: Record<string, unknown>): boolean {
  return "text" in props || "input" in props || "prompt" in props || "current" in props
}

function renderSessionPromptGlow(
  ctx: unknown,
  propsInput: unknown,
  tracker: GlowTracker,
  hostPrompt: HostPromptComponent | undefined,
): unknown {
  try {
    const props = isRecord(propsInput) ? propsInput : {}
    tracker.observeSlotProps(props)
    if (!hasSlotDraftShape(props)) tracker.refreshFromCapturedRef()
    const glow = tracker.get()
    const children: unknown = props["children"]
    if (children !== undefined && children !== null) {
      return <PromptGlow glow={glow}>{children as JSX.Element}</PromptGlow>
    }
    const HostPrompt = hostPrompt ?? hostPromptFromContext(ctx)
    if (HostPrompt) {
      const promptProps: Record<string, unknown> = { ...props }
      delete promptProps["children"]
      delete promptProps["session_id"]
      delete promptProps["on_submit"]
      if (typeof props["session_id"] === "string") promptProps["sessionID"] = props["session_id"]
      else if (typeof props["sessionID"] === "string") promptProps["sessionID"] = props["sessionID"]
      if (typeof props["visible"] === "boolean") promptProps["visible"] = props["visible"]
      if (typeof props["disabled"] === "boolean") promptProps["disabled"] = props["disabled"]
      promptProps["onSubmit"] = tracker.wrapSubmit(props["on_submit"] ?? props["onSubmit"])
      promptProps["ref"] = tracker.wrapRef(props["ref"])
      return (
        <PromptGlow glow={glow}>
          <HostPrompt {...promptProps} />
        </PromptGlow>
      )
    }
    return <PromptGlow glow={glow} text={tracker.getText()} />
  } catch {
    try {
      return <PromptGlow glow={tracker.get()} text={tracker.getText()} />
    } catch {
      return null
    }
  }
}

export function resolvePagesDir(options?: RegisterTuiWidgetOptions): string {
  if (options?.pagesDir) return options.pagesDir
  if (options?.agentDir) return pagesDirForAgentDir(options.agentDir)
  try {
    return pagesDirForAgentDir(canonicalAgentDir())
  } catch {
    return pagesDirForAgentDir(canonicalAgentDir({}))
  }
}

export function resolveRouteSpec(
  specs: PageSpec[],
  params?: Record<string, unknown> | null,
  latest?: PageSpec | null,
): PageSpec | null {
  const record = isRecord(params) ? params : {}
  const direct = record.spec
  if (isRecord(direct)) {
    const parsed = parsePageSpec(direct)
    if (parsed) return parsed
  }
  const wantedId =
    typeof record.id === "string"
      ? record.id
      : typeof record.pageId === "string"
        ? record.pageId
        : undefined
  if (wantedId) {
    return specs.find((spec) => spec.id === wantedId) ?? null
  }
  return specs[0] ?? latest ?? null
}

export function registerTuiWidget(apiInput: unknown, options: RegisterTuiWidgetOptions = {}): TuiWidgetHandle {
  const api: TuiPluginApiLike = isRecord(apiInput) ? (apiInput as TuiPluginApiLike) : {}
  const pagesDir = resolvePagesDir(options)

  let currentSpecs: PageSpec[] = []
  try {
    currentSpecs = options.initialSpecs ? [...options.initialSpecs] : listPageArtifacts(pagesDir)
  } catch {
    currentSpecs = []
  }
  let latestValue: PageSpec | null = currentSpecs[0] ?? null

  let signalGet: (() => PageSpec | null) | undefined
  let signalSet: ((spec: PageSpec | null) => void) | undefined
  try {
    const [get, set] = createSignal<PageSpec | null>(latestValue)
    signalGet = get
    signalSet = (spec) => {
      set(spec)
    }
  } catch {
    signalGet = undefined
    signalSet = undefined
  }

  const getLatest = (): PageSpec | null => {
    if (signalGet) {
      try {
        return signalGet()
      } catch {
        return latestValue
      }
    }
    return latestValue
  }
  const setLatest = (spec: PageSpec | null): void => {
    latestValue = spec
    try {
      signalSet?.(spec)
    } catch {
      // Plain-value fallback above still serves non-reactive renderers.
    }
  }

  let watcher: { close(): void } | undefined
  try {
    watcher = watchPageArtifacts(
      pagesDir,
      (specs) => {
        currentSpecs = specs
        setLatest(specs[0] ?? null)
      },
      options.debounceMs !== undefined ? { debounceMs: options.debounceMs } : undefined,
    )
  } catch {
    watcher = undefined
  }

  const glowTracker = createGlowTracker()
  let hostPrompt: HostPromptComponent | undefined
  try {
    hostPrompt = resolveHostPromptComponent(isRecord(api.ui) ? api.ui["Prompt"] : undefined)
  } catch {
    hostPrompt = undefined
  }

  let closed = false
  const handle: TuiWidgetHandle = {
    pagesDir,
    latest: () => getLatest(),
    specs: () => [...currentSpecs],
    promptGlow: () => glowTracker.get(),
    observePromptText: (text: string) => {
      glowTracker.observeText(text)
    },
    close(): void {
      if (closed) return
      closed = true
      try {
        glowTracker.dispose()
      } catch {
        // Glow tracker already disposed.
      }
      try {
        watcher?.close()
      } catch {
        // Watcher already closed.
      }
      watcher = undefined
    },
    dispose(): void {
      handle.close()
    },
  }

  try {
    if (typeof api.slots?.register === "function") {
      api.slots.register({
        slots: {
          sidebar_content: (_ctx?: unknown, _props?: unknown) => <SidebarPage spec={getLatest()} />,
          app_bottom: (_ctx?: unknown, _props?: unknown) => (
            <AppBottomStatus title={getLatest()?.title ?? null} glow={glowTracker.get()} />
          ),
          session_prompt: (slotCtx?: unknown, slotProps?: unknown) =>
            renderSessionPromptGlow(slotCtx, slotProps, glowTracker, hostPrompt),
        },
      })
    }
  } catch {
    // Slot registration is best-effort; the route below still works.
  }

  try {
    if (typeof api.route?.register === "function") {
      api.route.register([
        {
          name: TUI_ROUTE_NAME,
          render: (input?: { params?: Record<string, unknown> }) => {
            const params = isRecord(input?.params) ? input.params : isRecord(input) ? (input as Record<string, unknown>) : {}
            const spec = resolveRouteSpec(currentSpecs, params, getLatest())
            return <PageRoute spec={spec} />
          },
        },
      ])
    }
  } catch {
    // Route registration is best-effort.
  }

  try {
    if (typeof api.command?.register === "function") {
      api.command.register(() => [
        {
          title: TUI_COMMAND_TITLE,
          value: TUI_COMMAND_VALUE,
          description: "Open latest OMO page",
          category: "OMO",
          onSelect: () => {
            try {
              api.route?.navigate?.(TUI_ROUTE_NAME)
            } catch {
              // Navigation is best-effort.
            }
          },
        },
      ])
    }
  } catch {
    // Legacy command API is optional (deprecated in favour of keymap layers).
  }

  // Modern path (2.5.1): palette commands come from keymap layers. Register
  // the open-page command + a ctrl+o binding; guarded like everything else.
  try {
    // registerLayer surfaces are probed defensively above/below; failures stay silent by design
    if (typeof api.keymap?.registerLayer === "function") {
      const layerResult = api.keymap.registerLayer({
        commands: [
          {
            name: TUI_COMMAND_VALUE,
            title: TUI_COMMAND_TITLE,
            description: "Open latest OMO page",
            run: () => {
              try {
                api.route?.navigate?.(TUI_ROUTE_NAME)
              } catch {
                // Navigation is best-effort.
              }
            },
          },
        ],
        bindings: [{ key: "ctrl+o", cmd: TUI_COMMAND_VALUE }],
      })
      void layerResult
    }
  } catch (err) {
    void err
  }

  try {
    if (typeof api.lifecycle?.onDispose === "function") {
      api.lifecycle.onDispose(() => {
        handle.close()
      })
    }
  } catch {
    // Handle remains closable by the caller.
  }

  return handle
}


// --- V2 documented API (docs/build/plugins/cli, @opencode/plugin@2.5.1) ---
// setup(ctx): ui.slot claims, ui.router pages, ui.panel session panel,
// keymap.layer reactive commands. Legacy slots/route/command registration
// in registerTuiWidget above remains as the v1-host fallback path.

export interface TuiV2ContextLike {
  ui?: {
    Prompt?: unknown
    slot?: (claim: Record<string, unknown>) => unknown
    router?: {
      register?: (page: { name: string; render: (input: { data?: Record<string, unknown> }) => unknown }) => unknown
      navigate?: (destination: unknown) => void
    }
    panel?: {
      open?: (name: string, options?: { presentation?: string }) => boolean
      close?: () => void
      current?: () => unknown
    }
    toast?: { show?: (input: Record<string, unknown>) => void }
  }
  keymap?: {
    layer?: (factory: () => Record<string, unknown>) => unknown
    dispatch?: (id: string, input?: string) => unknown
  }
  lifecycle?: { onDispose?: (fn: () => void | Promise<void>) => unknown }
  [key: string]: unknown
}

export function registerTuiWidgetV2(ctxInput: unknown, options: RegisterTuiWidgetOptions = {}): TuiWidgetHandle {
  const ctx: TuiV2ContextLike = isRecord(ctxInput) ? (ctxInput as TuiV2ContextLike) : {}
  const pagesDir = resolvePagesDir(options)
  let currentSpecs: PageSpec[] = []
  try {
    currentSpecs = options.initialSpecs ? [...options.initialSpecs] : listPageArtifacts(pagesDir)
  } catch {
    currentSpecs = []
  }
  let latestValue: PageSpec | null = currentSpecs[0] ?? null
  let signalGet: (() => PageSpec | null) | undefined
  let signalSet: ((spec: PageSpec | null) => void) | undefined
  try {
    const [get, set] = createSignal<PageSpec | null>(latestValue)
    signalGet = get
    signalSet = (spec) => { set(spec) }
  } catch {
    signalGet = undefined
    signalSet = undefined
  }
  const getLatest = (): PageSpec | null => {
    if (signalGet) {
      try { return signalGet() } catch { return latestValue }
    }
    return latestValue
  }
  let watcher: { close(): void } | undefined
  try {
    watcher = watchPageArtifacts(pagesDir, (specs) => {
      currentSpecs = specs
      latestValue = specs[0] ?? null
      try { signalSet?.(latestValue) } catch { /* plain-value fallback */ }
    }, options.debounceMs !== undefined ? { debounceMs: options.debounceMs } : undefined)
  } catch {
    watcher = undefined
  }
  const glowTracker = createGlowTracker()
  let hostPromptV2: HostPromptComponent | undefined
  try {
    hostPromptV2 = resolveHostPromptComponent(isRecord(ctx.ui) ? ctx.ui["Prompt"] : undefined)
  } catch {
    hostPromptV2 = undefined
  }
  let closed = false
  const handle: TuiWidgetHandle = {
    pagesDir,
    latest: () => getLatest(),
    specs: () => [...currentSpecs],
    promptGlow: () => glowTracker.get(),
    observePromptText: (text: string) => { glowTracker.observeText(text) },
    close(): void {
      if (closed) return
      closed = true
      try { glowTracker.dispose() } catch { /* already disposed */ }
      try { watcher?.close() } catch { /* already closed */ }
      watcher = undefined
    },
    dispose(): void { handle.close() },
  }
  const keyMirror = new KeyMirror()
  const openPage = (): void => {
    try {
      const opened = ctx.ui?.panel?.open?.(TUI_PANEL_NAME)
      if (!opened) ctx.ui?.router?.navigate?.({ type: "plugin", name: TUI_ROUTE_NAME, data: {} })
    } catch {
      try { ctx.ui?.router?.navigate?.({ type: "plugin", name: TUI_ROUTE_NAME, data: {} }) } catch { /* best-effort */ }
    }
  }
  const glowForSession = (sessionID: string): KeywordGlow | null => {
    if (!sessionID) return null
    try {
      const data = (ctx as unknown as Record<string, unknown>)["data"]
      const sessions = isRecord(data) ? data["session"] : undefined
      const messages = isRecord(sessions) && isRecord(sessions["message"]) && typeof sessions["message"]["list"] === "function"
        ? (sessions["message"]["list"] as (id: string) => unknown)(sessionID)
        : undefined
      if (!Array.isArray(messages)) return null
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (!isRecord(msg)) continue
        const role = typeof msg["role"] === "string" ? msg["role"] : isRecord(msg["info"]) && typeof msg["info"]["role"] === "string" ? msg["info"]["role"] : ""
        const parts = Array.isArray(msg["parts"]) ? msg["parts"] : []
        const text = parts.map((part) => (isRecord(part) && typeof part["text"] === "string" ? part["text"] : "")).join("\n")
        if (role === "user" && text) {
          const glow = detectKeywordGlow(text)
          if (glow) { try { glowTracker.observeText(text) } catch { /* tracker guarded */ } }
          return glow
        }
      }
    } catch { return null }
    return null
  }
  const closedSessions = new Set<string>()
  let lastSidebarSessionID = ""
  try {
    ctx.ui?.slot?.({
      append: "sidebar.content",
      render: (input: unknown) => {
        const sessionID = isRecord(input) && typeof input["sessionID"] === "string" ? input["sessionID"] : ""
        if (sessionID) lastSidebarSessionID = sessionID
        if (sessionID && closedSessions.has(sessionID)) return <Show when={false}><SidebarPage spec={null} /></Show>
        // Post-submit glow: v2 has no session_prompt slot and exposes no draft
        // subscription, so the badge keys off the latest user message text
        // (reactive via data.session.message.list). While-typing glow has no
        // host surface on 2.5.1 — documented limitation, never faked.
        const glow = glowForSession(sessionID)
        return (
          <SidebarPage
            spec={getLatest()}
            glow={glow}
            onClose={() => {
              const target = lastSidebarSessionID || sessionID
              if (target) closedSessions.add(target)
            }}
          />
        )
      },
    })
  } catch { /* slot unavailable */ }
  try {
    ctx.ui?.slot?.({
      append: "session.composer.top",
      render: (_input: unknown) => {
        const glow = glowTracker.get()
        if (!glow) return <Show when={false}><text> </text></Show>
        return <text fg={glow.color}>{`▶ ${glow.label} active`}</text>
      },
    })
  } catch { /* composer slot unavailable */ }
  try {
    ctx.ui?.slot?.({
      append: "home.footer.status",
      render: (_input: unknown) => <AppBottomStatus title={getLatest()?.title ?? null} glow={glowTracker.get()} />,
    })
  try {
    ctx.ui?.slot?.({
      append: "prompt.footer.status",
      render: (input: unknown) => {
        const sessionID = isRecord(input) && typeof input["sessionID"] === "string" ? input["sessionID"] : lastSidebarSessionID
        const glow = glowForSession(sessionID || lastSidebarSessionID) ?? glowTracker.get()
        return <AppBottomStatus title={getLatest()?.title ?? null} glow={glow} />
      },
    })
  } catch { /* slot unavailable */ }
  } catch { /* slot unavailable */ }
  try {
    ctx.ui?.slot?.({
      append: "session_prompt",
      render: (input: unknown) => renderSessionPromptGlow(undefined, input, glowTracker, hostPromptV2),
    })
  } catch { /* slot unavailable */ }
  try {
    ctx.ui?.slot?.({
      append: "session.panel",
      render: (panel: unknown) => {
        const name = isRecord(panel) ? panel["name"] : undefined
        return (
          <Show when={name === TUI_PANEL_NAME}>
            <PageRoute spec={resolveRouteSpec(currentSpecs, {}, getLatest())} />
          </Show>
        )
      },
    })
  } catch { /* panel slot unavailable */ }
  try {
    ctx.ui?.router?.register?.({
      name: TUI_ROUTE_NAME,
      render: (input: { data?: Record<string, unknown> }) => (
        <PageRoute spec={resolveRouteSpec(currentSpecs, input?.data ?? {}, getLatest())} />
      ),
    })
  } catch { /* router unavailable */ }
  try {
    ctx.keymap?.layer?.(() => ({
      mode: "global",
      priority: 10,
      commands: [
        ...GLOW_KEY_CHARS.map((ch) => ({
          id: `omo.key.${ch === " " ? "space" : ch}`,
          bind: ch === " " ? "space" : ch,
          fallthrough: true,
          preventDefault: false,
          run: () => {
            keyMirror.push(ch)
            glowTracker.observeText(keyMirror.text())
          },
        })),
        {
          id: "omo.key.backspace",
          bind: "backspace",
          fallthrough: true,
          preventDefault: false,
          run: () => {
            keyMirror.backspace()
            glowTracker.observeText(keyMirror.text())
          },
        },
        {
          id: "omo.key.enter",
          bind: "enter",
          fallthrough: true,
          preventDefault: false,
          run: () => {
            keyMirror.clear()
            glowTracker.observeText("")
          },
        },
        {
          id: TUI_COMMAND_VALUE,
          title: TUI_COMMAND_TITLE,
          group: "OMO",
          description: "Open latest OMO page",
          palette: true,
          slash: { name: "omo-page" },
          run: () => { openPage() },
        },
        {
          id: "omo.close-page",
          title: "OMO: close page widget",
          group: "OMO",
          description: "Hide the OMO page sidebar widget for this session",
          palette: true,
          run: () => {
            if (lastSidebarSessionID) closedSessions.add(lastSidebarSessionID)
          },
        },
      ],
      bindings: [TUI_COMMAND_VALUE],
    }))
  } catch { /* keymap unavailable */ }
  try {
    ctx.lifecycle?.onDispose?.(() => { handle.close() })
  } catch { /* lifecycle unavailable */ }
  return handle
}

export function createTuiPluginV2(defaultOptions: RegisterTuiWidgetOptions = {}): {
  id: string
  setup: (ctx: unknown) => () => void
  tui: (api: TuiPluginApiLike, options?: TuiPluginOptionsLike | undefined, meta?: unknown) => Promise<void>
} {
  const legacy = createTuiPlugin(defaultOptions)
  return {
    id: TUI_PLUGIN_ID,
    setup: (ctx: unknown) => {
      let handle: TuiWidgetHandle | undefined
      try {
        const merged: RegisterTuiWidgetOptions = { ...defaultOptions }
        const ctxOptions = isRecord(ctx) ? ctx["options"] : undefined
        if (isRecord(ctxOptions)) {
          if (typeof ctxOptions["pagesDir"] === "string") merged.pagesDir = ctxOptions["pagesDir"]
          if (typeof ctxOptions["agentDir"] === "string") merged.agentDir = ctxOptions["agentDir"]
          if (typeof ctxOptions["debounceMs"] === "number") merged.debounceMs = ctxOptions["debounceMs"]
        }
        handle = registerTuiWidgetV2(ctx, merged)
      } catch {
        handle = undefined
      }
      return () => { try { handle?.close() } catch { /* already closed */ } }
    },
    tui: legacy.tui,
  }
}

export interface TuiPluginOptionsLike {
  pagesDir?: string
  agentDir?: string
  debounceMs?: number
  [key: string]: unknown
}

export interface TuiPluginModuleLike {
  id: string
  tui: (
    api: TuiPluginApiLike,
    options?: TuiPluginOptionsLike | undefined,
    meta?: unknown,
  ) => Promise<void>
}

export function createTuiPlugin(defaultOptions: RegisterTuiWidgetOptions = {}): TuiPluginModuleLike {
  return {
    id: TUI_PLUGIN_ID,
    tui: async (api, options) => {
      try {
        const merged: RegisterTuiWidgetOptions = { ...defaultOptions }
        if (options && isRecord(options)) {
          if (typeof options.pagesDir === "string") merged.pagesDir = options.pagesDir
          if (typeof options.agentDir === "string") merged.agentDir = options.agentDir
          if (typeof options.debounceMs === "number") merged.debounceMs = options.debounceMs
        }
        registerTuiWidget(api, merged)
      } catch {
        // Setup must never throw into the host TUI.
      }
    },
  }
}

export const tuiPlugin: TuiPluginModuleLike = createTuiPlugin()

const v2PluginDef = createTuiPluginV2()

// The documented entry (docs/build/plugins): Plugin.define({id, setup}).
// The legacy `tui` field rides along so v1-shaped loaders still find it.
export default {
  ...Plugin.define({ id: TUI_PLUGIN_ID, setup: v2PluginDef.setup }),
  tui: v2PluginDef.tui,
}

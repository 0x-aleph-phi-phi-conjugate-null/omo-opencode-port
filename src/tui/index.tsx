/** @jsxImportSource @opentui/solid */
import { Show, createSignal } from "solid-js"
import { Plugin } from "@opencode/plugin/tui"
import { canonicalAgentDir } from "../kernel/paths.ts"
import {
  listPageArtifacts,
  pagesDirForAgentDir,
  parsePageSpec,
  watchPageArtifacts,
  type PageSpec,
} from "./artifact-store.ts"
import { AppBottomStatus, PageRoute, SidebarPage } from "./components.tsx"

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
export { AppBottomStatus, PageRoute, SidebarPage } from "./components.tsx"
export type { PageChartSpec, PageSpec, PageTableSpec } from "./artifact-store.ts"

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

  let closed = false
  const handle: TuiWidgetHandle = {
    pagesDir,
    latest: () => getLatest(),
    specs: () => [...currentSpecs],
    close(): void {
      if (closed) return
      closed = true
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
            <AppBottomStatus title={getLatest()?.title ?? null} />
          ),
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
  let closed = false
  const handle: TuiWidgetHandle = {
    pagesDir,
    latest: () => getLatest(),
    specs: () => [...currentSpecs],
    close(): void {
      if (closed) return
      closed = true
      try { watcher?.close() } catch { /* already closed */ }
      watcher = undefined
    },
    dispose(): void { handle.close() },
  }
  const openPage = (): void => {
    try {
      const opened = ctx.ui?.panel?.open?.(TUI_PANEL_NAME)
      if (!opened) ctx.ui?.router?.navigate?.({ type: "plugin", name: TUI_ROUTE_NAME, data: {} })
    } catch {
      try { ctx.ui?.router?.navigate?.({ type: "plugin", name: TUI_ROUTE_NAME, data: {} }) } catch { /* best-effort */ }
    }
  }
  try {
    ctx.ui?.slot?.({
      append: "sidebar.content",
      render: (_input: unknown) => <SidebarPage spec={getLatest()} />,
    })
  } catch { /* slot unavailable */ }
  try {
    ctx.ui?.slot?.({
      append: "home.footer.status",
      render: (_input: unknown) => <AppBottomStatus title={getLatest()?.title ?? null} />,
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
        {
          id: TUI_COMMAND_VALUE,
          title: TUI_COMMAND_TITLE,
          group: "OMO",
          description: "Open latest OMO page",
          palette: true,
          slash: { name: "omo-page" },
          run: () => { openPage() },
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

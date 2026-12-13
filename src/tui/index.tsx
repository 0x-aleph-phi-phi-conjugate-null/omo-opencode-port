/** @jsxImportSource @opentui/solid */
import { createSignal } from "solid-js"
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
export const TUI_COMMAND_VALUE = "omo-open-page"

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

export default tuiPlugin

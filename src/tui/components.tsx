/** @jsxImportSource @opentui/solid */
import type { JSX } from "solid-js"
import type { PageSpec } from "./artifact-store.ts"
import { specToTextLines } from "./artifact-store.ts"
import {
  detectKeywordGlow,
  glowBoxPropsForGlow,
  type KeywordGlow,
} from "./glow.ts"

// Thin Solid wrappers over the pure text helpers in artifact-store.ts.
// Slot/host props are ignored here: the entry passes the latest spec in
// explicitly, so these components stay renderable in isolation.

export interface SidebarPageProps {
  spec?: PageSpec | null
  /** Hide the widget for this session (parent owns the closed state). */
  onClose?: () => void
  /** Active keyword glow derived from the latest user message, if any. */
  glow?: KeywordGlow | null
}

/** Pure title for the sidebar box: page title plus glow badge when active. */
export function sidebarTitleFor(spec: PageSpec | null | undefined, glow?: KeywordGlow | null): string {
  const base = spec?.title ?? "OMO page"
  return glow ? `${base} [${glow.label}]` : base
}

export function SidebarPage(props: SidebarPageProps) {
  const spec = props.spec ?? null
  if (!spec) {
    return (
      <box title="OMO page" flexDirection="column">
        <text>No page yet</text>
        {props.onClose ? <text onMouseDown={props.onClose}>[x] close</text> : null}
      </box>
    )
  }
  const lines = specToTextLines(spec)
  return (
    <box title={sidebarTitleFor(spec, props.glow ?? null)} flexDirection="column">
      {lines.map((line) => (
        <text>{line}</text>
      ))}
      <text>OMO: open page for full view</text>
      {props.onClose ? <text onMouseDown={props.onClose}>[x] close</text> : null}
    </box>
  )
}

export interface AppBottomStatusProps {
  title?: string | null
  spec?: PageSpec | null
  /** Resolved keyword glow for the current prompt draft, if any. */
  glow?: KeywordGlow | null
  /** Draft text fallback: glow is detected from this when `glow` is absent. */
  text?: string | null
}

export function AppBottomStatus(props: AppBottomStatusProps) {
  const title = props.title ?? props.spec?.title ?? null
  const base = title ? `OMO page: ${title}` : "OMO pages: none"
  const glow =
    props.glow ?? (typeof props.text === "string" ? detectKeywordGlow(props.text) : null)
  if (!glow) return <text>{base}</text>
  return <text fg={glow.color}>{`${base} [${glow.label}]`}</text>
}

export interface PromptGlowProps {
  /** Draft text to detect the glow from when `glow` is not supplied. */
  text?: string | null
  /** Pre-resolved glow for the current draft (entry tracks it via signal). */
  glow?: KeywordGlow | null
  /** The prompt element to frame (forwarded host children or host Prompt). */
  children?: JSX.Element
}

/**
 * Frames the prompt in a bordered box whose border takes the keyword glow
 * color (plus a `[MODE]` title badge) when the draft contains a keyword,
 * and the host-default border with no title for plain text. The decision
 * itself is pure (glowBoxPropsForGlow in glow.ts); this wrapper only
 * renders it. With no children it renders just the badge (or an empty
 * default-bordered box), so append-mode hosts still show the active mode.
 */
export function PromptGlow(props: PromptGlowProps) {
  const glow =
    props.glow ?? (typeof props.text === "string" ? detectKeywordGlow(props.text) : null)
  const boxProps = glowBoxPropsForGlow(glow)
  const child = props.children ?? null
  return (
    <box
      border={boxProps.border}
      borderColor={boxProps.borderColor}
      title={boxProps.title}
      titleColor={boxProps.titleColor}
      flexDirection="column"
    >
      {child ?? (glow ? <text fg={glow.color}>{`[${glow.label}]`}</text> : <text>{props.text ?? ""}</text>)}
    </box>
  )
}

export interface PageRouteProps {
  spec?: PageSpec | null
  imagePath?: string | null
}

export function PageRoute(props: PageRouteProps) {
  const spec = props.spec ?? null
  const imagePath = props.imagePath ?? spec?.imagePath ?? null
  const title = spec?.title ?? "OMO page"
  if (imagePath) {
    return (
      <box title={title} flexDirection="column">
        <image source={imagePath} />
        <text>OMO page</text>
      </box>
    )
  }
  if (!spec) {
    return (
      <box title="OMO page" flexDirection="column">
        <text>No page yet</text>
      </box>
    )
  }
  const lines = specToTextLines(spec)
  return (
    <box title={title} flexDirection="column">
      {lines.map((line) => (
        <text>{line}</text>
      ))}
      {spec.htmlPath ? <text>{spec.htmlPath}</text> : null}
      <text>Text view: open the HTML file in a browser for the full page</text>
    </box>
  )
}

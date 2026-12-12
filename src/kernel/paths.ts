import { homedir } from "node:os"
import { join, resolve } from "node:path"
import type { KernelPaths } from "./micro-feature.ts"

export function canonicalAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.OMO_CODING_AGENT_DIR || env.SENPI_CODING_AGENT_DIR || env.PI_CODING_AGENT_DIR
  if (explicit) return explicit
  return join(homedir(), ".omo", "agent")
}

export function isDesktopReserved(path: string): boolean {
  // Any segment counts: a path under desktop/ (or desktop.init-*/) is just as
  // reserved as the directory itself, and both separators count (Windows hosts,
  // trailing slashes). "desktop." covers the desktop.init-* family.
  return path.split(/[\\/]+/).some((seg) => seg === "desktop" || seg.startsWith("desktop."))
}

export function assertProjectDirSafe(projectDir: string, home: string = homedir()): string {
  if (isDesktopReserved(projectDir)) {
    throw new Error("refusing desktop-reserved project dir (OmO desktop app data, #9727)")
  }
  if (resolve(projectDir) === resolve(home)) {
    throw new Error("refusing to treat $HOME/.omo as project state (OmO home, #9727)")
  }
  return projectDir
}

export function resolveKernelPaths(input: {
  directory: string
  worktree?: string
  env?: NodeJS.ProcessEnv
  dataDir?: string
}): KernelPaths {
  const env = input.env ?? process.env
  const rawProjectDir = input.worktree ?? input.directory
  // Setup must never crash the host: when the project IS $HOME, its .omo is the
  // OmO home (#9727) — fall back to a synthetic project root instead of throwing.
  // assertProjectDirSafe remains strict for direct callers that want the refusal.
  const home = env.HOME ?? homedir()
  const projectDir =
    rawProjectDir === home || isDesktopReserved(rawProjectDir)
      ? join(home, ".omo-opencode-port")
      : rawProjectDir
  const agentDir = canonicalAgentDir(env)
  const dataDir = input.dataDir ?? join(agentDir, "opencode-port")
  for (const [label, dir] of [
    ["agentDir", agentDir],
    ["dataDir", dataDir],
  ] as const) {
    if (isDesktopReserved(dir)) {
      throw new Error(`refusing desktop-reserved ${label} (OmO desktop app data, #9727)`)
    }
  }
  return { agentDir, dataDir, projectDir }
}

export function userMemoryDir(agentID: string): string {
  return join(canonicalAgentDir(), "memory", "agents", agentID)
}

export function computerAuditDir(sessionID: string): string {
  return join(homedir(), ".omo", "computer-audit", sessionID)
}

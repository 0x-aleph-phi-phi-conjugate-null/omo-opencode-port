import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

// Upstream tree resolution for the standalone clone: the port was authored
// assuming the in-tree layout (packages/omo-opencode-port inside the
// upstream checkout), so sibling-package lookups resolved relative to the
// module. Standalone (~/omo-opencode-port), those relatives miss; the sync
// worktree (~/omo-upstream-dev, refreshed daily) and the main upstream
// checkout (~/omo-oc) are the peer trees that carry the same packages.
// Resolution order: $OMO_PORT_UPSTREAM_DIR, module ancestors (in-tree
// layout), then the peer trees. A root qualifies when it holds packages/.

export function upstreamTreeRoots(
  fromDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const roots: string[] = []
  const push = (candidate: string | undefined): void => {
    if (candidate && !roots.includes(candidate)) roots.push(candidate)
  }
  const configured = env.OMO_PORT_UPSTREAM_DIR?.trim()
  if (configured) push(configured)
  let dir = fromDir
  for (let depth = 0; depth < 6; depth++) {
    push(dir)
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  const home = env.HOME?.trim() ? env.HOME : homedir()
  push(join(home, "omo-upstream-dev"))
  push(join(home, "omo-oc"))
  return roots.filter((root) => existsSync(join(root, "packages")))
}

/** First upstream root's packages/ dir, when any root qualifies. */
export function upstreamPackagesDir(
  fromDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const [root] = upstreamTreeRoots(fromDir, env)
  return root ? join(root, "packages") : undefined
}

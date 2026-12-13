import { createHash } from "node:crypto"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
// Staged copy candidates for both layouts:
// - dev: src/prompts/ -> ../../assets/prompts/ultrawork
// - bundle: dist/ -> ../assets/prompts/ultrawork
const STAGED_DIRS = [
  join(HERE, "../assets/prompts/ultrawork"),
  join(HERE, "../../assets/prompts/ultrawork"),
]
const STAGED_DIR = STAGED_DIRS.find((dir) => existsSync(dir)) ?? STAGED_DIRS[0]!
// Repo source candidates (dev src/prompts and bundle dist layouts).
const REPO_SOURCE_DIRS = [
  join(HERE, "../../prompts-core/prompts/ultrawork"),
  join(HERE, "../../../prompts-core/prompts/ultrawork"),
  join(HERE, "../../../../prompts-core/prompts/ultrawork"),
]

function normalizeVariant(variant?: string): string {
  if (!variant || variant === "codex") return "default"
  const trimmed = variant.trim()
  if (
    !trimmed ||
    trimmed === "codex" ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..")
  ) {
    return "default"
  }
  return trimmed
}

function sha256Of(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex")
}

function readVariantBytes(variant: string): Buffer | undefined {
  const stagedPath = join(STAGED_DIR, `${variant}.md`)
  if (existsSync(stagedPath)) return readFileSync(stagedPath)
  for (const dir of REPO_SOURCE_DIRS) {
    const sourcePath = join(dir, `${variant}.md`)
    if (existsSync(sourcePath)) return readFileSync(sourcePath)
  }
  return undefined
}

function requireVariantBytes(variant?: string): Buffer {
  const normalized = normalizeVariant(variant)
  const bytes = readVariantBytes(normalized)
  if (bytes) return bytes
  const searched = [join(STAGED_DIR, `${normalized}.md`), ...REPO_SOURCE_DIRS.map((dir) => join(dir, `${normalized}.md`))]
  throw new Error(
    `ultrawork prompt "${normalized}" not found: staged copy (assets/prompts/ultrawork/) and repo source (prompts-core/prompts/ultrawork/) are both missing. Searched: ${searched.join(", ")}. Run script/build-assets.ts to stage the real prompt.`,
  )
}

export function loadUltraworkPrompt(variant?: string): string {
  return requireVariantBytes(variant).toString("utf8")
}

function listVariantsInDir(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .map((name) => name.slice(0, -".md".length))
    .filter((name) => name.length > 0 && name !== "codex")
    .sort()
}

export function listUltraworkVariants(): string[] {
  const staged = listVariantsInDir(STAGED_DIR)
  if (staged.length > 0) return staged
  for (const dir of REPO_SOURCE_DIRS) {
    const fromRepo = listVariantsInDir(dir)
    if (fromRepo.length > 0) return fromRepo
  }
  return []
}

export function ultraworkPromptSha256(variant?: string): string {
  return sha256Of(requireVariantBytes(variant))
}

export function verifyStagedMatchesSource(): { ok: boolean; mismatches: string[] } {
  const repoDir = REPO_SOURCE_DIRS.find((dir) => existsSync(dir))
  if (!repoDir) {
    return { ok: false, mismatches: ["repo source missing: prompts-core/prompts/ultrawork"] }
  }
  const files = readdirSync(repoDir)
    .filter((name) => name.endsWith(".md"))
    .sort()
  if (files.length === 0) {
    return { ok: false, mismatches: ["repo source empty: prompts-core/prompts/ultrawork"] }
  }
  const mismatches: string[] = []
  for (const file of files) {
    const label = `prompts/ultrawork/${file}`
    const stagedPath = join(STAGED_DIR, file)
    if (!existsSync(stagedPath)) {
      mismatches.push(`${label}: staged missing`)
      continue
    }
    const sourceHash = sha256Of(readFileSync(join(repoDir, file)))
    const stagedHash = sha256Of(readFileSync(stagedPath))
    if (stagedHash !== sourceHash) {
      mismatches.push(`${label}: staged ${stagedHash} != source ${sourceHash}`)
    }
  }
  return { ok: mismatches.length === 0, mismatches }
}

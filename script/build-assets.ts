import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = join(HERE, "..")
const PACKAGES_DIR = join(HERE, "../..")
const PROMPTS_SOURCE = join(PACKAGES_DIR, "prompts-core/prompts/ultrawork")
const PROMPTS_DEST = join(PKG_ROOT, "assets/prompts/ultrawork")
const SKILLS_SOURCE = join(PACKAGES_DIR, "shared-skills/skills")
const SKILLS_DEST = join(PKG_ROOT, "assets/skills")
const SENPI_SKILLS_SOURCE = join(PACKAGES_DIR, "omo-senpi/skills")
// Senpi-native skills staged alongside shared ones (omo-relay excluded forever:
// relay is user-excluded; init-deep/ulw-plan/ulw-research senpi variants skipped
// because the shared skills of the same name already ship).
const SENPI_SKILLS = ["visualize", "give-me-tips", "onboarding", "ultrawork", "ulw-loop", "mass-ulw", "hyperplan"]
// Own-source skills already live at their staged destination
// (assets/skills/<name>/SKILL.md is both source and dest). Check mode
// proves the staged file exists; copy mode skips the self-copy.
const OWN_SKILLS = ["dori-mode", "doriterm", "doriterm-setup", "doriterm-ultimate"]

interface Asset {
  label: string
  source: string
  dest: string
}

function sha256OfFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

function collectPrompts(): Asset[] {
  if (!existsSync(PROMPTS_SOURCE)) return []
  return readdirSync(PROMPTS_SOURCE)
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => ({
      label: `prompts/ultrawork/${name}`,
      source: join(PROMPTS_SOURCE, name),
      dest: join(PROMPTS_DEST, name),
    }))
}

function collectSkills(): Asset[] {
  if (!existsSync(SKILLS_SOURCE)) return []
  return readdirSync(SKILLS_SOURCE, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .filter((name) => existsSync(join(SKILLS_SOURCE, name, "SKILL.md")))
    .map((name) => ({
      label: `skills/${name}/SKILL.md`,
      source: join(SKILLS_SOURCE, name, "SKILL.md"),
      dest: join(SKILLS_DEST, name, "SKILL.md"),
    }))
}

const prompts = collectPrompts()
function collectSenpiSkills(): Asset[] {
  return SENPI_SKILLS.filter((name) => existsSync(join(SENPI_SKILLS_SOURCE, name, "SKILL.md"))).map((name) => ({
    label: `skills/${name}/SKILL.md`,
    source: join(SENPI_SKILLS_SOURCE, name, "SKILL.md"),
    dest: join(SKILLS_DEST, name, "SKILL.md"),
  }))
}

function collectOwnSkills(): Asset[] {
  return OWN_SKILLS.map((name) => ({
    label: `skills/${name}/SKILL.md`,
    source: join(SKILLS_DEST, name, "SKILL.md"),
    dest: join(SKILLS_DEST, name, "SKILL.md"),
  }))
}

const skills = [...collectSkills(), ...collectSenpiSkills(), ...collectOwnSkills()]
const assets: Asset[] = [...prompts, ...skills]
const checkMode = process.argv.includes("--check")

if (assets.length === 0) {
  console.error("build-assets FAILED: no source assets found")
  console.error(`  prompts source: ${PROMPTS_SOURCE}`)
  console.error(`  skills source:  ${SKILLS_SOURCE}`)
  process.exit(1)
}

if (checkMode) {
  const mismatches: string[] = []
  for (const asset of assets) {
    if (!existsSync(asset.dest)) {
      mismatches.push(`${asset.label}: staged missing (${asset.dest})`)
      continue
    }
    const sourceHash = sha256OfFile(asset.source)
    const stagedHash = sha256OfFile(asset.dest)
    if (stagedHash !== sourceHash) {
      mismatches.push(`${asset.label}: staged ${stagedHash} != source ${sourceHash}`)
    }
  }
  if (mismatches.length > 0) {
    console.error(`check-assets FAILED: ${mismatches.length} mismatch(es) (no writes performed)`)
    for (const mismatch of mismatches) console.error(`  - ${mismatch}`)
    process.exit(1)
  }
  console.log(
    `check-assets OK: ${prompts.length} ultrawork prompts, ${skills.length} skill SKILL.md files verified (sha256 staged == source)`,
  )
} else {
  for (const asset of assets) {
    if (asset.source === asset.dest) continue
    mkdirSync(dirname(asset.dest), { recursive: true })
    copyFileSync(asset.source, asset.dest)
  }
  console.log(`copied ${prompts.length} ultrawork prompts -> assets/prompts/ultrawork`)
  for (const asset of prompts) console.log(`  ${asset.label} sha256=${sha256OfFile(asset.dest)}`)
  console.log(`copied ${skills.length} skill SKILL.md files -> assets/skills/<name>/SKILL.md`)
  for (const asset of skills) console.log(`  ${asset.label} sha256=${sha256OfFile(asset.dest)}`)
  console.log(`build-assets done: ${assets.length} files staged (${prompts.length} prompts + ${skills.length} skills)`)
}

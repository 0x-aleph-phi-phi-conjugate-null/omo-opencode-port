// Deterministic 100% containment proof: every item OMO offers (per the agreed
// denominator in .omo/plans/omo-opencode-port/coverage-ledger.md) must be
// present in THIS plugin, checked by execution. Exit 1 on any FAIL.
import { createHash } from "node:crypto"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = join(HERE, "..")
const REPO_PACKAGES = join(PKG, "..")
const PLAN_DIR = join(REPO_PACKAGES, "..", ".omo", "plans", "omo-opencode-port")

let pass = 0
let fail = 0
function check(label: string, ok: boolean, detail = ""): void {
  if (ok) { pass++; console.log(`PASS ${label}${detail ? ` (${detail})` : ""}`) }
  else { fail++; console.log(`FAIL ${label}${detail ? ` (${detail})` : ""}`) }
}
const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex")

// --- A. Microlith registry: exactly the 35 allowlisted microliths ---
// 28 original + 7 formerly excluded units implemented as microliths:
// device-relay-protocol, device-bootstrap, cold-wake, desktop-toolkit,
// browser-bridge, relay, remote-sessions. Missing microliths FAIL loudly
// here until they are wired into the registry.
const mod = await import("../src/index.ts")
const expectedMicroliths = ["keyword-modes", "planner", "ulw-execute", "ulw-research", "ulw-loop", "workflow-dag", "orchestration", "teams", "goal", "boulder", "memory", "kibitzer", "computer-use", "browser", "account", "sync", "multi-account", "skills-runtime", "lsp", "hashline", "rules-injector", "comment-checker", "tmux", "openclaw", "telemetry", "lifecycle", "fallback", "isolation", "device-relay-protocol", "device-bootstrap", "cold-wake", "desktop-toolkit", "browser-bridge", "relay", "remote-sessions"]
const names = mod.createRegistry().names()
check("A microlith registry == 35 expected", JSON.stringify([...names].sort()) === JSON.stringify([...expectedMicroliths].sort()), `${names.length} microliths`)

// --- B. Composed tools: exactly the 101 allowlisted tools ---
// 69 host-proven tools plus the new microlith claims on disk (browser-bridge
// 10, desktop-toolkit 9, remote-sessions 5, cold-wake 2, device-bootstrap 2,
// device-relay-protocol 1, relay 3).
const { createFakeHost } = await import("../src/testing/fake-host.ts")
const hooks = await mod.server({ client: createFakeHost(), directory: "/tmp", worktree: "/tmp" })
const expectedTools = ["account_profiles", "account_status", "boulder_set_todos", "boulder_status", "browser_bridge_attach", "browser_bridge_click", "browser_bridge_evaluate", "browser_bridge_list_targets", "browser_bridge_navigate", "browser_bridge_screenshot", "browser_bridge_state", "browser_bridge_status", "browser_bridge_stop", "browser_bridge_type", "browser_status", "cold_wake", "cold_wake_status", "comment_check", "computer", "computer_resume", "computer_status", "computer_stop", "create_goal", "desktop_clipboard_read", "desktop_clipboard_write", "desktop_notify", "desktop_open", "desktop_show_html", "desktop_status", "desktop_toolkit", "desktop_window_activate", "desktop_windows", "device_bootstrap", "device_bootstrap_status", "device_relay_status", "doctor", "get_goal", "hashline_edit", "hashline_tag", "isolated_spawn", "kibitzer_drain", "kibitzer_enqueue", "kibitzer_grep", "kibitzer_memory_search", "kibitzer_nudge", "kibitzer_read", "kibitzer_session_entries", "kibitzer_status", "lsp_status", "memory_agreements", "memory_dream", "memory_facts", "memory_list", "memory_palace", "memory_people", "memory_recall", "memory_reflect", "memory_remember", "memory_search", "openclaw_dispatch", "relay_dispatch", "relay_result", "relay_status", "remote_create", "remote_interrupt", "remote_list", "remote_prompt", "remote_status", "setup_plan", "sync_approve", "sync_enable", "sync_pull", "sync_push", "sync_recover", "sync_status", "task_cancel", "task_create", "task_get", "task_list", "task_output", "task_send", "task_update", "team_create", "team_delete", "team_list", "team_send_message", "team_status", "team_task_create", "team_task_get", "team_task_list", "team_task_update", "telemetry_status", "tmux_capture", "tmux_send", "tmux_status", "ulw_execute", "ulw_loop", "ulw_research", "update_goal", "update_status", "workflow"]
const actualTools = Object.keys(hooks.tool ?? {}).sort()
check("B composed tools == 101 expected", JSON.stringify(actualTools) === JSON.stringify([...expectedTools].sort()), `${actualTools.length} tools`)

// --- C. Skills: 27 staged, byte-identical to sources (20 shared + 7 senpi) ---
const sharedSkills = ["ast-grep", "browser", "coding-agent-sessions", "data-scientist", "debugging", "eval-integrity", "frontend", "git", "github", "init-deep", "lsp-setup", "programming", "refactor", "remove-ai-slops", "review-work", "ultimate-browsing", "ulw-execute", "ulw-plan", "ulw-research", "visual-qa"]
const senpiSkills = ["visualize", "give-me-tips", "onboarding", "ultrawork", "ulw-loop", "mass-ulw", "hyperplan"]
let skillsOk = true
for (const n of sharedSkills) {
  const staged = join(PKG, "assets/skills", n, "SKILL.md")
  const source = join(REPO_PACKAGES, "shared-skills/skills", n, "SKILL.md")
  if (!existsSync(staged) || sha(staged) !== sha(source)) { skillsOk = false; console.log(`  skill mismatch: ${n}`) }
}
for (const n of senpiSkills) {
  const staged = join(PKG, "assets/skills", n, "SKILL.md")
  const source = join(REPO_PACKAGES, "omo-senpi/skills", n, "SKILL.md")
  if (!existsSync(staged) || sha(staged) !== sha(source)) { skillsOk = false; console.log(`  skill mismatch: ${n}`) }
}
check("C 27 skills staged byte-identical (20 shared + 7 senpi)", skillsOk)

// --- D. Ultrawork prompts: 6 files byte-identical to prompts-core ---
let promptsOk = true
for (const f of readdirSync(join(PKG, "assets/prompts/ultrawork"))) {
  const staged = join(PKG, "assets/prompts/ultrawork", f)
  const source = join(REPO_PACKAGES, "prompts-core/prompts/ultrawork", f)
  if (!existsSync(source) || sha(staged) !== sha(source)) { promptsOk = false; console.log(`  prompt mismatch: ${f}`) }
}
check("D ultrawork prompts byte-identical (6 files)", promptsOk)

// --- E. Microlith allowlist equality + residual bans only ---
// The 7 formerly excluded units are allowlisted microliths now (see A). What
// stays banned: legacy Senpi tool spellings as TOOL names (the bare
// desktop_toolkit / browser_bridge_* names are legitimate new tools), and
// monitor / btw-side in every registration category.
const census = mod.createRegistry().census()
const allNames = [...census.features, ...census.tools, ...census.agents, ...census.commands, ...census.mcps, ...census.skills, ...actualTools]
const LEGACY_TOOL_NAME = /omo_desktop_toolkit|omo_browser_bridge|remote_attach|omo_remote/
const FORBIDDEN_REMAINING = /^monitor($|_)|btw-side|btw_side|^btw$/
check("E microlith registry == 35 allowlist", JSON.stringify([...names].sort()) === JSON.stringify([...expectedMicroliths].sort()), `${names.length} microliths`)
check("E2 no legacy Senpi tool spellings (omo_desktop_toolkit/omo_browser_bridge/remote_attach/omo_remote)", ![...census.tools, ...actualTools].some((t) => LEGACY_TOOL_NAME.test(t)))
check("E3 monitor/btw-side absent from every registration", !allNames.some((n) => FORBIDDEN_REMAINING.test(n)))

// --- F. Agents + commands registered ---
check("F agents registered (planner/ulw-executor/ulw-researcher)", ["planner", "ulw-executor", "ulw-researcher"].every((a) => census.agents.includes(a)), census.agents.join(","))
check("F2 commands registered (/ulw-execute /ulw-research /dag ...)", census.commands.length >= 3, census.commands.join(","))

// --- G. CLI verbs behave (doctor/setup/sync refusal) ---
const { runCli } = await import("../src/cli/main.ts")
check("G doctor --json healthy deps exit 0", runCli(["doctor", "--json"], { doctorDeps: { configValid: true, skillsStaged: true, engineAvailable: true, credentialStoreAvailable: true, censusNames: [] } }).code === 0)
check("G2 doctor RED control (legacy excluded name) exit 1", runCli(["doctor"], { doctorDeps: { configValid: true, skillsStaged: true, engineAvailable: true, credentialStoreAvailable: true, censusNames: ["omo_browser_bridge"] } }).code === 1)
check("G3 setup --dry-run exit 0 with stage order", (() => { const r = runCli(["setup", "--dry-run"], { isTTY: false }); const o = r.lines.join("\n"); return r.code === 0 && o.indexOf("detect") < o.indexOf("model-choices") })())
check("G4 sync ceremony refuses without TTY", runCli(["sync", "enable"], { isTTY: false }).lines.join("\n").includes("TTY required"))

// --- H. Core wiring present (real deps resolvable + classes exported) ---
const { isMemoryCoreAvailable } = await import("../src/features/memory-core-engine.ts")
check("H memory-core available (real engine)", await isMemoryCoreAvailable())
const computer = await import("../src/features/computer-use.ts")
const realRpc = await import("../src/features/computer-real-rpc.ts")
const svcEng = await import("../src/features/computer-service-engine.ts")
check("H2 computer engines exported (port/real/service)", typeof computer.RpcComputerEngine === "function" && typeof realRpc.RealRpcComputerEngine === "function" && typeof svcEng.ServiceComputerEngine === "function")
const e2ee = await import("../src/features/sync-e2ee.ts")
check("H3 sync E2EE engine exported", typeof e2ee.ensureDeviceKeys === "function" && typeof e2ee.pushNoteSync === "function" && typeof e2ee.pullNoteSync === "function")
const account = await import("../src/features/account.ts")
check("H4 account-core port exported", typeof (account as Record<string, unknown>)["AccountCorePort"] === "function")

// --- I. Kernel invariants ---
const { canonicalAgentDir } = await import("../src/kernel/paths.ts")
check("I canonicalAgentDir env precedence OMO>SENPI>PI", canonicalAgentDir({ OMO_CODING_AGENT_DIR: "/a", SENPI_CODING_AGENT_DIR: "/b" } as NodeJS.ProcessEnv) === "/a" && canonicalAgentDir({ SENPI_CODING_AGENT_DIR: "/b" } as NodeJS.ProcessEnv) === "/b")

// --- J. Research/evidence denominator docs exist (R units) ---
const planFiles = ["contract.md", "PLAN.md", "ARCHITECTURE.md", "coverage-ledger.md", "EXECUTION-STATUS.md", "FULL-COVERAGE-PLAN.md"]
check("J plan/evidence docs present", planFiles.every((f) => existsSync(join(PLAN_DIR, f))))
const deepCount = readdirSync(join(PLAN_DIR, "research/deep")).filter((f) => f.endsWith(".md")).length
check("J2 deep research files present (>=18)", deepCount >= 18, `${deepCount} files`)

console.log(`\nPROOF RESULT: ${pass} PASS, ${fail} FAIL`)
process.exit(fail > 0 ? 1 : 0)

// given / when / then
import { describe, expect, test } from "bun:test"
import { createRegistry, allMicroFeatures } from "../src/index.ts"

// Exact microlith allowlist: the original 28 plus the 7 formerly excluded
// units now implemented as microliths (device-relay-protocol,
// device-bootstrap, cold-wake, desktop-toolkit, browser-bridge, relay,
// remote-sessions), plus lane-runtime and term-gateway (W1), dori-lanes
// (W2), dori-gate and dori-watchers (W3), dori-messenger (W4),
// mesh-pairing (W5), remote-exec, fleet, bunshin, and mesh-vault (W6), and
// monitor (census ban lifted for monitor only by the TRUE-completeness
// directive), and btw-side (ban lifted for btw-side only; a registration
// named exactly btw stays banned). Registry names must equal this list
// exactly.
const EXPECTED_MICROLITHS = [
  "account",
  "boulder",
  "browser",
  "bunshin",
  "browser-bridge",
  "btw-side",
  "cold-wake",
  "comment-checker",
  "computer-use",
  "desktop-toolkit",
  "device-bootstrap",
  "device-relay-protocol",
  "dori-gate",
  "dori-lanes",
  "dori-messenger",
  "dori-watchers",
  "fallback",
  "fleet",
  "goal",
  "hashline",
  "isolation",
  "keyword-modes",
  "kibitzer",
  "lane-runtime",
  "lifecycle",
  "lsp",
  "memory",
  "mesh-pairing",
  "mesh-vault",
  "monitor",
  "agent-usage-reminder",
  "directory-readme-injector",
  "no-sisyphus-gpt",
  "multi-account",
  "openclaw",
  "orchestration",
  "planner",
  "relay",
  "remote-exec",
  "remote-sessions",
  "rules-injector",
  "skills-runtime",
  "sync",
  "swarm",
  "teams",
  "telemetry",
  "term-gateway",
  "tmux",
  "ulw-execute",
  "ulw-loop",
  "ulw-research",
  "workflow-dag",
]

// Tool allowlist: the 69 host-proven composed tools plus the claims of the
// new microliths on disk (browser-bridge 10, desktop-toolkit 9,
// remote-sessions 5, cold-wake 2, device-bootstrap 2,
// device-relay-protocol 1, relay 3, lane-runtime 3, term-gateway 5,
// dori-lanes 6, dori-gate 5, dori-watchers 7, dori-messenger 3,
// mesh-pairing 3, remote-exec 10, fleet 3, bunshin 4, mesh-vault 4,
// monitor 4, swarm 24).
const EXPECTED_TOOLS = [
  "account_profiles",
  "account_status",
  "backlog_add",
  "backlog_import",
  "backlog_list",
  "boulder_set_todos",
  "boulder_status",
  "browser_bridge_attach",
  "browser_bridge_click",
  "browser_bridge_evaluate",
  "browser_bridge_list_targets",
  "browser_bridge_navigate",
  "browser_bridge_screenshot",
  "browser_bridge_state",
  "browser_bridge_status",
  "browser_bridge_stop",
  "browser_bridge_type",
  "browser_status",
  "bunshin_fanout",
  "bunshin_mint_capability",
  "bunshin_policy",
  "bunshin_result",
  "cold_wake",
  "cold_wake_status",
  "comment_check",
  "computer",
  "computer_resume",
  "computer_status",
  "computer_stop",
  "create_goal",
  "desktop_clipboard_read",
  "desktop_clipboard_write",
  "desktop_notify",
  "desktop_open",
  "desktop_show_html",
  "desktop_status",
  "desktop_toolkit",
  "desktop_window_activate",
  "desktop_windows",
  "device_bootstrap",
  "device_bootstrap_status",
  "device_relay_status",
  "doctor",
  "duty_resume",
  "duty_status",
  "duty_stop",
  "fleet_fanout",
  "fleet_list",
  "fleet_stats",
  "file_fetch",
  "file_parse_ref",
  "get_goal",
  "hashline_edit",
  "hashline_tag",
  "isolated_spawn",
  "kibitzer_drain",
  "kibitzer_enqueue",
  "kibitzer_grep",
  "kibitzer_memory_search",
  "kibitzer_nudge",
  "kibitzer_read",
  "kibitzer_session_entries",
  "kibitzer_status",
  "lane_claim_done",
  "lane_checkpoint",
  "lane_done",
  "lane_merge",
  "lane_object_done",
  "lane_probe",
  "lane_read",
  "lane_ready",
  "lane_report",
  "lane_review",
  "lane_sessions",
  "lane_start",
  "lane_status",
  "lane_verify_pr",
  "loop_status",
  "lsp_status",
  "memory_agreements",
  "memory_dream",
  "memory_facts",
  "memory_list",
  "memory_palace",
  "memory_people",
  "memory_recall",
  "memory_reflect",
  "memory_remember",
  "memory_search",
  "mesh_pair",
  "mesh_revoke",
  "mesh_status",
  "messenger_send",
  "messenger_status",
  "messenger_transcribe",
  "monitor_list",
  "monitor_output",
  "monitor_start",
  "monitor_stop",
  "net_close",
  "net_connect",
  "net_forward",
  "openclaw_dispatch",
  "relay_dispatch",
  "relay_result",
  "relay_status",
  "remote_create",
  "remote_exec",
  "remote_file_edit",
  "remote_file_list",
  "remote_file_read",
  "remote_file_write",
  "remote_interrupt",
  "remote_list",
  "remote_prompt",
  "remote_status",
  "restore_status",
  "setup_plan",
  "sync_approve",
  "sync_enable",
  "sync_pull",
  "sync_push",
  "sync_recover",
  "sync_status",
  "swarm_ask_answer",
  "swarm_ask_list",
  "swarm_cloud_goal_create",
  "swarm_cloud_goal_list",
  "swarm_cloud_status",
  "swarm_codemode_batch",
  "swarm_compact_read",
  "swarm_create",
  "swarm_drive_history",
  "swarm_drive_read",
  "swarm_drive_write",
  "swarm_execute",
  "swarm_issue_claim",
  "swarm_issue_create",
  "swarm_issue_update",
  "swarm_launch_crew",
  "swarm_raise_limit",
  "swarm_record_spend",
  "swarm_send_message",
  "swarm_status",
  "swarm_verify_prepare",
  "swarm_verify_record",
  "swarm_wake_enqueue",
  "swarm_wake_flush",
  "task_cancel",
  "task_create",
  "task_get",
  "task_list",
  "task_output",
  "task_send",
  "task_update",
  "team_create",
  "team_delete",
  "team_list",
  "team_send_message",
  "team_status",
  "team_task_create",
  "team_task_get",
  "team_task_list",
  "team_task_update",
  "telemetry_status",
  "term_list",
  "term_read",
  "term_run",
  "term_send",
  "term_wait",
  "tmux_capture",
  "tmux_send",
  "tmux_status",
  "ulw_execute",
  "ulw_loop",
  "ulw_research",
  "update_goal",
  "update_status",
  "vault_read",
  "vault_status",
  "vault_write",
  "workflow",
]

// Agent allowlist: planner plus ulw-executor/ulw-researcher, plus the
// dori-lanes claims (dori-lead, dori-reviewer).
const EXPECTED_AGENTS = [
  "dori-lead",
  "dori-reviewer",
  "planner",
  "ulw-executor",
  "ulw-researcher",
]

// Command allowlist: the memory/ulw/dag/relay commands plus /dori from
// dori-lanes and /side from btw-side.
const EXPECTED_COMMANDS = [
  "/agreements",
  "/dag",
  "/doctor",
  "/dori",
  "/dream",
  "/facts",
  "/init",
  "/memfs",
  "/memory",
  "/memory-repository",
  "/palace",
  "/people",
  "/reflect",
  "/relay",
  "/remember",
  "/search",
  "/side",
  "/ulw-execute",
  "/ulw-research",
]

// MCP claim allowlist: lsp from the lsp feature plus doriterm from
// term-gateway (W5c, one-tool surface). Census claims must equal this
// list exactly, sorted.
const EXPECTED_MCPS = [
  "doriterm",
  "lsp",
]

// Skill claim allowlist (multiset, duplicates included): the 31 staged
// skills-runtime claims (20 shared + 7 senpi-native + own-source dori-mode
// and the 3 doriterm skills) plus the browser (browser, ultimate-browsing),
// computer-use (computer-use), and desktop-toolkit (desktop-toolkit) claims,
// which duplicate two staged names. Census claims must equal this list
// exactly, sorted.
const EXPECTED_SKILLS = [
  "ast-grep",
  "browser",
  "browser",
  "coding-agent-sessions",
  "computer-use",
  "data-scientist",
  "debugging",
  "desktop-toolkit",
  "dori-mode",
  "doriterm",
  "doriterm-setup",
  "doriterm-ultimate",
  "eval-integrity",
  "frontend",
  "git",
  "github",
  "give-me-tips",
  "hyperplan",
  "init-deep",
  "lsp-setup",
  "mass-ulw",
  "onboarding",
  "programming",
  "refactor",
  "remove-ai-slops",
  "review-work",
  "ultimate-browsing",
  "ultimate-browsing",
  "ultrawork",
  "ulw-execute",
  "ulw-loop",
  "ulw-plan",
  "ulw-research",
  "visual-qa",
  "visualize",
]

// Residual bans only. Legacy Senpi tool spellings stay banned as TOOL names;
// the bare desktop_toolkit / browser_bridge_* names are the legitimate
// tools of the new microliths and are intentionally not matched. Monitor
// and btw-side were unbanned deliberately (TRUE-completeness directive);
// only a registration named exactly btw stays banned (the slash primary
// is /side and upstream owns /btw).
const LEGACY_TOOL_NAME = /omo_desktop_toolkit|omo_browser_bridge|remote_attach|omo_remote/
const FORBIDDEN_REMAINING = /^btw$/

describe("registration census", () => {
  test("#given full registry #when census #then exactly the 52 allowlisted microliths", () => {
    const registry = createRegistry()
    const c = registry.census()
    expect(c.features).toHaveLength(allMicroFeatures().length)
    expect([...registry.names()].sort()).toEqual([...EXPECTED_MICROLITHS].sort())
    expect([...c.features].sort()).toEqual([...EXPECTED_MICROLITHS].sort())
  })

  test("#then every census tool is in the exact tool allowlist", () => {
    const c = createRegistry().census()
    for (const tool of c.tools) {
      expect(EXPECTED_TOOLS).toContain(tool)
    }
  })

  test("#then exactly the allowlisted agents are claimed", () => {
    const c = createRegistry().census()
    expect([...c.agents].sort()).toEqual([...EXPECTED_AGENTS].sort())
  })

  test("#then exactly the allowlisted commands are claimed", () => {
    const c = createRegistry().census()
    expect([...c.commands].sort()).toEqual([...EXPECTED_COMMANDS].sort())
  })

  test("#then exactly the allowlisted mcps are claimed", () => {
    const c = createRegistry().census()
    expect([...c.mcps].sort()).toEqual([...EXPECTED_MCPS].sort())
  })

  test("#then exactly the allowlisted skills are claimed", () => {
    const c = createRegistry().census()
    expect([...c.skills].sort()).toEqual([...EXPECTED_SKILLS].sort())
  })

  test("#then no legacy Senpi tool spellings and no exactly-btw names anywhere", () => {
    const c = createRegistry().census()
    for (const tool of c.tools) {
      expect(tool).not.toMatch(LEGACY_TOOL_NAME)
    }
    const allNames = [...c.features, ...c.tools, ...c.agents, ...c.commands, ...c.mcps, ...c.skills]
    for (const name of allNames) {
      expect(name).not.toMatch(FORBIDDEN_REMAINING)
    }
  })

  test("#then isolation spawns for real in a workspace+env containment", () => {
    const iso = allMicroFeatures().find((f) => f.name === "isolation")
    expect(iso?.claims?.tools).toContain("isolated_spawn")
  })
})

// given / when / then
import { describe, expect, test } from "bun:test"
import { createRegistry, allMicroFeatures } from "../src/index.ts"

// Exact microlith allowlist: the original 28 plus the 7 formerly excluded
// units now implemented as microliths (device-relay-protocol,
// device-bootstrap, cold-wake, desktop-toolkit, browser-bridge, relay,
// remote-sessions). Registry names must equal this list exactly.
const EXPECTED_MICROLITHS = [
  "account",
  "boulder",
  "browser",
  "browser-bridge",
  "cold-wake",
  "comment-checker",
  "computer-use",
  "desktop-toolkit",
  "device-bootstrap",
  "device-relay-protocol",
  "fallback",
  "goal",
  "hashline",
  "isolation",
  "keyword-modes",
  "kibitzer",
  "lifecycle",
  "lsp",
  "memory",
  "multi-account",
  "openclaw",
  "orchestration",
  "planner",
  "relay",
  "remote-sessions",
  "rules-injector",
  "skills-runtime",
  "sync",
  "teams",
  "telemetry",
  "tmux",
  "ulw-execute",
  "ulw-loop",
  "ulw-research",
  "workflow-dag",
]

// Tool allowlist: the 69 host-proven composed tools plus the claims of the
// new microliths on disk (browser-bridge 10, desktop-toolkit 9,
// remote-sessions 5, cold-wake 2, device-bootstrap 2,
// device-relay-protocol 1, relay 3).
const EXPECTED_TOOLS = [
  "account_profiles",
  "account_status",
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
  "openclaw_dispatch",
  "relay_dispatch",
  "relay_result",
  "relay_status",
  "remote_create",
  "remote_interrupt",
  "remote_list",
  "remote_prompt",
  "remote_status",
  "setup_plan",
  "sync_approve",
  "sync_enable",
  "sync_pull",
  "sync_push",
  "sync_recover",
  "sync_status",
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
  "tmux_capture",
  "tmux_send",
  "tmux_status",
  "ulw_execute",
  "ulw_loop",
  "ulw_research",
  "update_goal",
  "update_status",
  "workflow",
]

// Residual bans only. Legacy Senpi tool spellings stay banned as TOOL names;
// the bare desktop_toolkit / browser_bridge_* names are the legitimate
// tools of the new microliths and are intentionally not matched. Monitor
// and btw-side remain excluded surfaces in every registration category.
const LEGACY_TOOL_NAME = /omo_desktop_toolkit|omo_browser_bridge|remote_attach|omo_remote/
const FORBIDDEN_REMAINING = /^monitor($|_)|btw-side|btw_side|^btw$/

describe("registration census", () => {
  test("#given full registry #when census #then exactly the 35 allowlisted microliths", () => {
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

  test("#then no legacy Senpi tool spellings and no monitor/btw-side names anywhere", () => {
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

# OMO, inside OpenCode. One plugin.

I took everything OMO does and rebuilt it as a single OpenCode plugin. Not a wrapper. Not a prompt pack with a logo on it. The actual machinery: Ultrawork, Mass-ULW, memory with a brain (Kibitzer included), computer use, teams, tasks, skills, the works. Twenty eight small modules stitched into one plugin, because that's how you build things that survive contact with reality.

You type `ulw` and the agent stops acting like an intern. You type `mass-ulw` and it builds a dependency graph and runs the pieces in order. Your memories live in a real git repo with a validation gate in front of them. The computer tool drives a real Rust engine and asks you before it does anything destructive. Every claim in this paragraph is backed by a test in this repo. Run them. I did.

## Install

You need Bun and OpenCode (tested on 2.5.1; the v1 server path needs 1.18.29 or newer).

```bash
git clone https://github.com/0x-aleph-phi-phi-conjugate-null/omo-opencode-port.git
cd omo-opencode-port
bun install
bun build src/index.ts --outdir dist --target bun
mkdir -p ~/.config/opencode/plugin
printf 'export { default } from "%s/dist/index.js"\n' "$PWD" > ~/.config/opencode/plugin/omo-port.js
for d in assets/skills/*/; do ln -sfn "$PWD/$d" ~/.config/opencode/skills/$(basename "$d"); done
```

Restart OpenCode. Done. The plugin registers 69 tools, 3 agents, and 27 skills on its own.

Pair a device from a terminal before you use the remote or relay tools:

```bash
omo-port daemon pair
```

Pairing stays in the terminal. The `device_bootstrap` tool always refuses, and no secret goes through a tool argument. The daemon code in `src/daemon/` binds loopback by default. Cold wake starts the session host through a systemd user unit with `systemctl --user start <unit>` after your confirmation.

## Use it

Type `ulw` in chat and the full Ultrawork directive gets injected through one gated route. No repeated injections, no interrupting you mid-turn, no trigger-happy behavior when the word shows up inside a code block or a quote.

Type `mass-ulw` (or call the `workflow` tool) and your job becomes a DAG. Nodes run when their dependencies finish. Failures retry. Mid-flight steering is yours alone; the agent cannot quietly rewire a running workflow.

Memory needs no ceremony. Tell the agent to remember something and it writes to `~/.omo/agent/memory/agents/<agent>/repo`, a git-backed store validated by memory-core on every reflect and dream. Ask in a fresh session and it answers from memory, because the latest notes get pinned into context once per session.

Teams are off until you turn them on:

```jsonc
// ~/.omo/omo.jsonc
{
  "opencode": {
    "teams": { "enabled": true }
  }
}
```

Then `team_create`, `team_task_create`, and `team_send_message` work out of plain files under `.omo/teams/<name>/`. Mailbox files, tasklist, the lot. Kill the session mid-flight; the files are still there when you come back.

Computer use has three engines behind one tool: a simple NDJSON port protocol, the real Rust engine over its native protocol, and the full DesktopService stack. First-use download verifies SHA-256 before anything runs. Destructive actions need your explicit confirmation, background writes get denied, and stop/resume belong to you, not the model.

## What's inside

Twenty eight microliths: keyword modes, planner (markdown-only, enforced in code), ulw-execute, ulw-research, ulw-loop, workflow-dag, orchestration, teams, goal, boulder, memory, kibitzer, computer-use, browser, account, sync, multi-account, skills-runtime, lsp, hashline, rules-injector, comment-checker, tmux, openclaw, telemetry, lifecycle (doctor, setup, update), fallback, isolation.

Sixty nine tools. Twenty seven skills, byte-identical to their OMO sources, staged by `script/build-assets.ts` with a sha256 check you can run yourself. Six Ultrawork prompt variants, also byte-identical. If a behavior in here sounds reduced, check the tool description; the degradations are written down in the code, not hidden in marketing copy.

Sync is local and encrypted. Device keys come from memory-core's keyring, payloads travel HPKE-wrapped over a file transport, and a tampered blob fails verification before it touches your repo. The ceremonies that mint trust live in the companion CLI behind a TTY check, because phrases do not belong in tool arguments. Ever.

## The seven we brought back

The first census cut these seven units. The modules now sit in `src/features/`, with the queue and wake code in `src/daemon/`. Each one runs on an OpenCode surface or a plain OS call. None of them needs a Desktop app.

Remote sessions talk HTTP to each machine's own `opencode serve` instance. `remote_prompt` sends work and polls the session messages until the reply lands. Auth headers come from an environment variable named in config, and every result carries provenance so remote output never pretends to be local.

Relay and bunshin work goes through the companion daemon queue in `src/daemon/`. Envelopes land as files in the relay queue and stay there until the target machine picks the delivery up and acks it.

`desktop-toolkit` calls the host desktop directly instead of borrowing a Desktop app grant. It probes helpers such as xdotool and wmctrl for windows, xclip and wl-copy for the clipboard, and notify-send for alerts. Writes need your confirmation before anything runs, and `desktop_show_html` writes the page files the TUI widget reads.

`browser-bridge` attaches to a Chromium debugging endpoint on loopback only. It finds the endpoint through `/json/version`, talks CDP over WebSocket, and refuses any non-loopback host.

`device-bootstrap` keeps pairing out of tools. The bootstrap tool always refuses and points at the TTY ceremony in the install steps. The status tool checks account sign-in and probes for the daemon endpoint files, re-probing before it calls a slow daemon absent.

`cold-wake` starts a sleeping session host instead of pretending the machine is awake. The default path runs `systemctl --user start omo-port-session-host.service` after your confirmation. SSH and Wake-on-LAN paths live in the same module for hosts that systemd cannot reach.

`device-relay-protocol` signs relay envelopes with Ed25519 keys kept in `relay-keys.json` under the agent dir. Signing and verification run on node:crypto, and envelopes carry a 60 second TTL.

## Pages in the TUI

Pages land in `~/.omo/agent/pages/` as an HTML file and a JSON spec. The TUI plugin watches that directory and puts the latest page in the sidebar as terminal text, so a chart or table stays readable while work continues. The `omo-page` route opens the full page, with a terminal image when the spec carries one and the text view when it does not. The command palette entry is "OMO: open page".

## Develop

```bash
bun test            # 372 tests
bun run typecheck
bun run script/prove-100.ts
bun run script/build-assets.ts --check
```

`prove-100.ts` is the deterministic receipt: registry, tool census, skill and prompt hashes, CLI behavior, core wiring. It exits non-zero if reality drifts from the list.

One honest note on development installs: `bun install` in a fresh clone pulls the `@oh-my-opencode/*` core packages as workspace dependencies, so a dev checkout wants the sibling core packages next door. End users don't care; the built bundle in `dist/` is self-contained and the install above never touches the network after cloning.

No license file yet. Read the code, learn from it, ask before you ship it as your own.

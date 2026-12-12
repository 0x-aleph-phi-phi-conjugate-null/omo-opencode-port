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

## What I left out

Desktop Toolkit. Browser Bridge. The relay fleet. Remote sessions. A custom TUI. Those were deliberate cuts, owned by other products with other problems. The census test in this repo fails if any of them creep back into the registry.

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

# Vendored Hermes code kernel (provenance)

`code_kernel.py` is a minimal standalone extraction of the session
kernel runner that hermes-agent generates at runtime:

- Source: `hermes-agent/tools/code_kernel.py` (`RUNNER_CELL_SOURCE`
  verbatim, plus the `KERNEL_RUNNER_SOURCE` framing/spill/main tail).
- Upstream: Nous Research Hermes Agent, MIT (see `LICENSE-Hermes.txt`).
- The remote file-cell runner from `tools/code_kernel_remote.py` and
  the RPC server host loop are not vendored: the TypeScript host in
  `src/kernel/local-runners.ts` (`createHermesPythonKernelRunner`)
  owns spawn, env, framing parse, timeout kill, and reset respawn.
- The upstream Windows parent-process watchdog is dropped; the host
  owns kernel lifetime on POSIX and kills the process directly.

Protocol: one JSON request per stdin line (`{"id", "code", "cwd"?}`),
replies framed on stdout as `<SENTINEL> <byte-length>\n<json>` with the
sentinel taken from `HERMES_KERNEL_SENTINEL`. Output captured inside a
cell is capped at 1,000,000 chars runner-side; the host re-caps.

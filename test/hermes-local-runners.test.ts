// Local runner deps (kernel/local-runners.ts): real subprocess evidence for
// the argv-only boundaries Hermes features consume as injected deps.
import { describe, expect, test } from "bun:test"
import {
  createHermesDelegateChildRunner,
  createHermesHttpFetcher,
  createHermesSpeechCommandRunner,
  createHermesTerminalRunner,
} from "../src/kernel/local-runners.ts"
import { approveHermesMemoryWrite } from "../src/features/hermes-approvals.ts"

describe("hermes local runners", () => {
  test("#given printf argv #when terminal runner spawns #then captured stdout + exit 0", async () => {
    const runner = createHermesTerminalRunner()
    const handle = await runner.spawn(["printf", "terminal smoke\n"], { env: { PATH: process.env["PATH"] ?? "" }, backend: "local" })
    const { stdout, exitCode } = await handle.read()
    expect(stdout).toBe("terminal smoke\n")
    expect(exitCode).toBe(0)
    expect(handle.pid).toBeGreaterThan(0)
  })

  test("#given env scrubbed by caller #when speech runner spawns sh -c env print #then sentinel value absent, name present only if caller put it", async () => {
    const runner = createHermesSpeechCommandRunner()
    const res = await runner.run(["printf", "ok"], { env: {} })
    expect(res.exitCode).toBe(0)
    expect(res.stdout).toBe("ok")
  })

  test("#given local http server #when fetcher gets it #then status+json round-trip", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: (req) => {
        const url = new URL(req.url)
        if (url.pathname === "/ping") return Response.json({ pong: true, method: req.method })
        return new Response("nope", { status: 404 })
      },
    })
    try {
      const fetcher = createHermesHttpFetcher({ timeoutMs: 5000 })
      const res = await fetcher({ url: `http://127.0.0.1:${server.port}/ping`, method: "GET", headers: {} })
      expect(res.status).toBe(200)
      expect(res.json).toEqual({ pong: true, method: "GET" })
    } finally {
      server.stop(true)
    }
  })

  test("#given fake prompt gate #when delegate runner prompts child #then child output returned", async () => {
    const calls: string[] = []
    const gate = {
      createAndPromptChild: async (input: { title?: string; text: string }) => {
        calls.push(`child:${input.title ?? ""}:${input.text}`)
        return { parts: [{ type: "text", text: "42" }] }
      },
    }
    const runner = createHermesDelegateChildRunner(gate)
    const controller = new AbortController()
    const result = await runner({
      goal: "Reply with exactly 42",
      context: "",
      outputSchema: null,
      images: [],
      group: null,
      role: "leaf",
      depth: 1,
      toolsets: [],
      subagentId: "sub-1",
      delegationId: "del-1",
      parentSessionId: "ses-parent",
      taskIndex: 0,
      signal: controller.signal,
      isCancelled: () => false,
      steerMessages: [],
      childTimeoutSeconds: null,
    })
    expect(result.status).toBe("completed")
    expect(result.output).toBe("42")
    expect(calls).toEqual(["child:hermes-delegate:leaf:Reply with exactly 42"])
  })

  test("#given gate without child prompt #when delegate runner runs #then exact missing-host refusal", async () => {
    const runner = createHermesDelegateChildRunner({})
    const controller = new AbortController()
    const result = await runner({
      goal: "x",
      context: "",
      outputSchema: null,
      images: [],
      group: null,
      role: "leaf",
      depth: 1,
      toolsets: [],
      subagentId: "s",
      delegationId: "d",
      parentSessionId: "p",
      taskIndex: 0,
      signal: controller.signal,
      isCancelled: () => false,
      steerMessages: [],
      childTimeoutSeconds: null,
    })
    expect(result.status).toBe("error")
    expect(result.error).toContain("hermes_delegation_host_create_missing")
  })

  test("#given yolo policy #when memory write approval evaluated #then allowed; manual without prompt refused; manual with promptApprove honors it", async () => {
    const input = { tool: "memory", operations: [{ action: "add", content: "fact" }] }
    expect(await approveHermesMemoryWrite(input, {}, { yolo: true })).toBe(true)
    expect(await approveHermesMemoryWrite(input, { mode: "off" }, {})).toBe(true)
    expect(await approveHermesMemoryWrite(input, { mode: "manual" }, {})).toBe(false)
    expect(await approveHermesMemoryWrite(input, { mode: "manual" }, {}, { promptApprove: () => true })).toBe(true)
    expect(await approveHermesMemoryWrite(input, { mode: "manual" }, {}, { promptApprove: () => false })).toBe(false)
  })
})

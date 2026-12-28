// given / when / then
// W12 audit closure: every init-default gap wired in the Hermes port,
// proven against real fs/subprocess/fetch/gate seams. Host binaries
// (python3, ffmpeg) branch on their actual presence: present means the
// real path runs, absent means the exact binary-name refusal is asserted.
import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { CdpTransport } from "../src/features/browser-bridge.ts"
import { createFeatureContext } from "../src/kernel/context.ts"
import type { HostClient } from "../src/kernel/host-types.ts"
import {
  createHermesBrowserHarness,
  createHermesCronTurnRunner,
  createHermesFfmpegCropper,
  createHermesPythonKernelRunner,
} from "../src/kernel/local-runners.ts"
import type { MicroFeature } from "../src/kernel/micro-feature.ts"
import { PromptGate } from "../src/kernel/prompt-gate.ts"
import { createHermesApiServerFeature } from "../src/features/hermes-api-server.ts"
import { createHermesBlueprintsFeature } from "../src/features/hermes-blueprints.ts"
import { createHermesCronEngineFeature } from "../src/features/hermes-cron-engine.ts"
import { HermesCronStore } from "../src/features/hermes-cron-store.ts"
import { createHermesDesktopBridgeFeature } from "../src/features/hermes-desktop-bridge.ts"
import { createHermesExecuteCodeFeature } from "../src/features/hermes-execute-code.ts"
import { createHermesGatewayPipelineFeature } from "../src/features/hermes-gateway-pipeline.ts"
import type { HermesHttpFetcher, HermesHttpResponse } from "../src/features/hermes-image-gen.ts"
import { createHermesImageGenFeature } from "../src/features/hermes-image-gen.ts"
import { createHermesKanbanFeature } from "../src/features/hermes-kanban.ts"
import { createHermesManagedWorkersFeature } from "../src/features/hermes-managed-workers.ts"
import { createHermesRelayBotsFeature } from "../src/features/hermes-relay-bots.ts"
import { createHermesSkillsAuthoringFeature } from "../src/features/hermes-skills-authoring.ts"
import { createHermesSkillsHubFeature } from "../src/features/hermes-skills-hub.ts"
import { createHermesTerminalBackendsFeature } from "../src/features/hermes-terminal-backends.ts"
import { createHermesWebhooksFeature } from "../src/features/hermes-webhooks.ts"

const dirs: string[] = []

function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs.length = 0
  delete process.env["HERMES_API_SERVER_KEY"]
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function svc<T>(services: Map<string, unknown>, key: string): T {
  const value = services.get(key)
  if (value === undefined) throw new Error(`missing service '${key}'`)
  return value as T
}

const baseClient: HostClient = {
  session: {
    prompt: async () => undefined,
    promptAsync: async () => undefined,
    messages: async () => undefined,
    abort: async () => undefined,
  },
}

function recordingClient(promptText = "child-answer"): {
  client: HostClient
  creates: Array<Record<string, unknown>>
  prompts: Array<{ path: { id: string }; body: Record<string, unknown> }>
} {
  const creates: Array<Record<string, unknown>> = []
  const prompts: Array<{ path: { id: string }; body: Record<string, unknown> }> = []
  const client: HostClient = {
    session: {
      prompt: async (input) => {
        prompts.push(input)
        return { parts: [{ type: "text", text: promptText }] }
      },
      promptAsync: async () => undefined,
      messages: async () => undefined,
      abort: async () => undefined,
      create: async (input) => {
        creates.push(input.body)
        return { id: `child-${creates.length}` }
      },
    },
  }
  return { client, creates, prompts }
}

async function initFeature<C>(
  feature: MicroFeature<C>,
  directory: string,
  opts: {
    services?: Map<string, unknown>
    durableConfig?: Record<string, unknown>
    promptGate?: PromptGate
    client?: HostClient
  } = {},
): Promise<Map<string, unknown>> {
  const services = opts.services ?? new Map<string, unknown>()
  const composed = createFeatureContext({
    client: opts.client ?? baseClient,
    directory,
    durableConfig: opts.durableConfig ?? {},
    services,
    dataDir: directory,
    ...(opts.promptGate !== undefined ? { promptGate: opts.promptGate } : {}),
  })
  await feature.init(composed.forFeature(feature))
  return services
}

function binaryPresent(bin: string, versionArg = "--version"): boolean {
  try {
    const res = spawnSync(bin, [versionArg], { encoding: "utf8" })
    return res.status === 0 && res.error === undefined
  } catch {
    return false
  }
}

async function rejectionOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run()
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
  throw new Error("expected the call to reject, but it resolved")
}

// ---------------------------------------------------------------------------
// 1. Browser harness
// ---------------------------------------------------------------------------

describe("w12 browser harness", () => {
  test("#given a stub spawner and fetcher that answers on the third poll #when exec runs #then chromium argv spawned and code evaluated over the stub transport", async () => {
    const spawns: string[][] = []
    let polls = 0
    let killed = 0
    const harness = createHermesBrowserHarness({
      binaries: ["chromium"],
      freePort: async () => 9222,
      sleepMs: async () => undefined,
      spawner: (argv) => {
        spawns.push([...argv])
        return { pid: 4242, kill: () => { killed += 1 } }
      },
      fetcher: async () => {
        polls += 1
        return polls >= 3
          ? { status: 200, json: { webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/x" } }
          : { status: 503 }
      },
      transport: {
        fetchJson: async () => ({}),
        connect: async (wsUrl) => ({
          send: async (_method: string, params?: Record<string, unknown>) => ({ result: { value: { echo: params?.["expression"] ?? "", wsUrl } } }),
          close: () => undefined,
        }),
      } satisfies CdpTransport,
    })
    const out = await harness({ code: "1+1", session: "s1" })
    expect(out).toEqual({ echo: "1+1", wsUrl: "ws://127.0.0.1:9222/devtools/browser/x" })
    expect(polls).toBe(3)
    expect(spawns).toHaveLength(1)
    expect(spawns[0]![0]).toBe("chromium")
    expect(spawns[0]).toContain("--headless=new")
    expect(spawns[0]).toContain("--remote-debugging-port=9222")
    expect(spawns[0]!.some((a) => a.startsWith("--user-data-dir="))).toBe(true)
    expect(harness.endpoint()).toBe("http://127.0.0.1:9222")
    await harness.close()
    expect(killed).toBe(1)
  })

  test("#given a spawner that always throws ENOENT #when exec runs #then refusal names the exact binary", async () => {
    const harness = createHermesBrowserHarness({
      binaries: ["chromium"],
      sleepMs: async () => undefined,
      spawner: () => {
        throw new Error("spawn chromium ENOENT")
      },
      fetcher: async () => ({ status: 503 }),
      transport: {
        fetchJson: async () => ({}),
        connect: async () => {
          throw new Error("unreachable")
        },
      },
    })
    const message = await rejectionOf(() => harness({ code: "1", session: "s" }))
    expect(message).toContain("hermes_browser_binary_missing")
    expect(message).toContain("chromium")
  })
})

// ---------------------------------------------------------------------------
// 2. Python code kernel (vendored runner, real subprocess)
// ---------------------------------------------------------------------------

describe("w12 python kernel", () => {
  test("#given the vendored runner and a real python3 #when cells run #then state persists, arithmetic answers, and an unknown binary refuses by exact name", async () => {
    const missing = createHermesPythonKernelRunner({ pythonBin: "python3-w12-absent-bin" })
    const refused = await rejectionOf(async () => {
      await missing.spawn(["python3-w12-absent-bin"], { env: {}, timeoutMs: 5000 })
    })
    expect(refused).toContain("hermes_code_kernel_binary_missing")
    expect(refused).toContain("python3-w12-absent-bin")

    if (!binaryPresent("python3")) {
      // No interpreter on this host: the refusal above is the contract.
      expect(refused).toContain("ENOENT")
      return
    }
    const runner = createHermesPythonKernelRunner()
    const handle = await runner.spawn(["python3"], { env: { PATH: process.env["PATH"] ?? "" }, timeoutMs: 10_000 })
    expect(handle.pid).toBeGreaterThan(0)
    try {
      const first = await handle.send({ id: "cell-1", code: "x = 40" })
      expect(first.status).toBe("ok")
      const second = await handle.send({ id: "cell-2", code: "print(x + 2)" })
      expect(second.status).toBe("ok")
      expect(second.stdout).toContain("42")
      expect(second.execution_count).toBe(2)
    } finally {
      handle.kill()
      await handle.wait()
    }
  })

  test("#given the execute-code feature init #when used #then the vendored kernel serves cells and reset drops state", async () => {
    const dir = freshDir("w12-exec-")
    const services = await initFeature(createHermesExecuteCodeFeature({ stagingDir: join(dir, "staging") }), dir)
    const service = svc<{ execute: (args: Record<string, unknown>) => Promise<Record<string, unknown>> }>(
      services,
      "hermes-execute-code-service",
    )
    if (!binaryPresent("python3")) {
      const refusedResult = await service.execute({ code: "print(1)", sessionID: "s1" })
      expect(refusedResult["ok"]).toBe(false)
      expect(String(refusedResult["error"] ?? "")).toContain("python3")
      return
    }
    const set = await service.execute({ code: "y = 6 * 7", sessionID: "s1" })
    expect(set["ok"]).toBe(true)
    const read = await service.execute({ code: "print(y)", sessionID: "s1" })
    expect(read["ok"]).toBe(true)
    expect(String(read["stdout"] ?? "")).toContain("42")
    const reset = await service.execute({ code: "print(y)", sessionID: "s1", reset: true })
    expect(reset["reset"]).toBe(true)
    expect(reset["ok"]).toBe(false)
    expect(String(reset["traceback"] ?? "")).toContain("NameError")
  })
})

// ---------------------------------------------------------------------------
// 3. Cron model pin: gate passthrough + cron-engine resolver + approval
// ---------------------------------------------------------------------------

describe("w12 cron model pin and approval", () => {
  test("#given PromptGate with a pinned model #when a child is prompted #then model rides create and prompt bodies in v2 shape", async () => {
    const { client, creates, prompts } = recordingClient()
    const gate = new PromptGate(client)
    await gate.createAndPromptChild({ title: "t", text: "hello", model: { providerID: "nous", modelID: "m-1" } })
    expect(creates).toHaveLength(1)
    expect(creates[0]!["model"]).toEqual({ providerID: "nous", id: "m-1" })
    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.path.id).toBe("child-1")
    expect(prompts[0]!.body["model"]).toEqual({ providerID: "nous", id: "m-1" })
  })

  test("#given a pinned cron job #when the turn runner fires #then the fake gate records the pinned model", async () => {
    const home = freshDir("w12-pinjob-")
    const store = new HermesCronStore(home, { gates: { mainModelPin: () => ({ provider: "openai", model: "gpt-pin-1" }) } })
    const created = await store.createJob({ schedule: "every 10m", prompt: "pinned digest", pinned: true })
    expect(created.ok).toBe(true)
    if (!created.ok) throw new Error("unreachable")
    const seen: Array<Record<string, unknown>> = []
    const fakeGate = {
      createAndPromptChild: async (input: Record<string, unknown>) => {
        seen.push(input)
        return { parts: [{ type: "text", text: "turn done" }] }
      },
    }
    const runner = createHermesCronTurnRunner(fakeGate)
    const result = await runner({
      job: created.value,
      prompt: "pinned digest",
      sessionId: "s1",
      executionId: "e1",
      scheduledInstantMs: null,
      extraSlot: false,
      signal: new AbortController().signal,
      inactivityTimeoutSeconds: 60,
      isCancelled: () => false,
    })
    expect(result.status).toBe("completed")
    expect(result.output).toBe("turn done")
    expect(seen).toHaveLength(1)
    expect(seen[0]!["model"]).toEqual({ providerID: "openai", modelID: "gpt-pin-1" })
  })

  test("#given cron-engine init with config defaults #when a pinned job is created #then the pin resolver snapshots provider and model", async () => {
    const dir = freshDir("w12-cronpin-")
    const services = await initFeature(createHermesCronEngineFeature(), dir, {
      durableConfig: { "hermes-cron-engine": { defaultModelProvider: "openai", defaultModelId: "gpt-cfg-1" } },
    })
    const service = svc<{ store: HermesCronStore }>(services, "hermes-cron-service")
    const created = await service.store.createJob({ schedule: "every 10m", prompt: "cfg pinned", pinned: true })
    expect(created.ok).toBe(true)
    if (created.ok) {
      expect(created.value.provider).toBe("openai")
      expect(created.value.model).toBe("gpt-cfg-1")
    }
  })

  test("#given a memory-write-approve service and requireApproval #when cron-engine creates a job #then approval is consulted and the job lands", async () => {
    const dir = freshDir("w12-cronapprove-")
    const approvals: Array<Record<string, unknown>> = []
    const services = new Map<string, unknown>([
      [
        "hermes-memory-write-approve",
        async (input: Record<string, unknown>) => {
          approvals.push(input)
          return true
        },
      ],
    ])
    await initFeature(createHermesCronEngineFeature({ storeOpts: { gates: { requireApproval: true } } }), dir, { services })
    const service = svc<{ store: HermesCronStore }>(services, "hermes-cron-service")
    const created = await service.store.createJob({ schedule: "every 10m", prompt: "needs approval" })
    expect(created.ok).toBe(true)
    expect(approvals).toHaveLength(1)
    expect(approvals[0]!["tool"]).toBe("cronjob_manage")
  })
})

// ---------------------------------------------------------------------------
// 4. Kanban defaults: gate spawn, loopback attachment fetch, artifact store
// ---------------------------------------------------------------------------

describe("w12 kanban defaults", () => {
  test("#given feature init over a fake gate #when the dispatcher ticks #then the worker child prompt carries the task", async () => {
    const dir = freshDir("w12-kanban-spawn-")
    const rec = recordingClient()
    const gate = new PromptGate(rec.client)
    const services = await initFeature(createHermesKanbanFeature(), dir, { promptGate: gate })
    const service = svc<{
      execute: (tool: string, args: Record<string, unknown>) => Promise<unknown>
      store: { tickDispatcher: (board: unknown, nowMs: number) => Promise<unknown> }
    }>(services, "hermes-kanban-service")
    const created = (await service.execute("kanban_create", { title: "Spawn me", assignee: "worker-a" })) as Record<string, unknown>
    expect(created["ok"]).toBe(true)
    const taskId = String(created["id"] ?? "")
    expect(taskId).not.toBe("")
    const ticked = (await service.store.tickDispatcher(undefined, Date.now())) as { ok: boolean; value?: Record<string, unknown> }
    expect(ticked.ok).toBe(true)
    const claimed = ticked.value?.["claimed"] as Array<Record<string, unknown>>
    expect(claimed).toHaveLength(1)
    expect(claimed[0]!["spawned"]).toBe(true)
    expect(rec.prompts).toHaveLength(1)
    const text = String((rec.prompts[0]!.body["parts"] as Array<Record<string, unknown>>)[0]?.["text"] ?? "")
    expect(text).toContain(taskId)
    expect(text).toContain("worker-a")
  })

  test("#given a loopback attachment server and allowLoopback opt-in #when kanban_attach_url runs #then bytes land as an attachment", async () => {
    const dir = freshDir("w12-kanban-attach-")
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(new Uint8Array([104, 105]), { headers: { "content-type": "text/plain" } }),
    })
    try {
      const services = await initFeature(createHermesKanbanFeature({ allowLoopbackAttachmentFetch: true }), dir)
      const service = svc<{ execute: (tool: string, args: Record<string, unknown>) => Promise<unknown> }>(services, "hermes-kanban-service")
      const created = (await service.execute("kanban_create", { title: "Attach", assignee: "a" })) as Record<string, unknown>
      const taskId = String(created["id"] ?? "")
      const port = server.port!
      const attached = (await service.execute("kanban_attach_url", {
        task_id: taskId,
        url: `http://127.0.0.1:${port}/notes/hello.txt`,
      })) as Record<string, unknown>
      expect(attached["ok"]).toBe(true)
      expect(attached["filename"]).toBe("hello.txt")
      expect(attached["size_bytes"]).toBe(2)
      const refused = (await service.execute("kanban_attach_url", {
        task_id: taskId,
        url: "http://169.254.169.254/latest/meta-data/",
      })) as Record<string, unknown>
      expect(refused["ok"]).toBe(false)
    } finally {
      void server.stop(true)
    }
  })

  test("#given a bare artifact filename in the artifact store #when completing a claimed task #then the artifact is stored as an attachment", async () => {
    const dir = freshDir("w12-kanban-artifact-")
    const rec = recordingClient()
    const gate = new PromptGate(rec.client)
    const services = await initFeature(createHermesKanbanFeature(), dir, { promptGate: gate })
    const artifactDir = join(dir, "hermes", "kanban-artifacts")
    mkdirSync(artifactDir, { recursive: true })
    writeFileSync(join(artifactDir, "report.txt"), "artifact-body")
    const service = svc<{
      execute: (tool: string, args: Record<string, unknown>) => Promise<unknown>
      store: {
        tickDispatcher: (board: unknown, nowMs: number) => Promise<{ ok: boolean; value?: Record<string, unknown> }>
        showTask: (board: unknown, taskId: string) => { ok: boolean; value?: { task?: Record<string, unknown> } }
        completeTask: (board: unknown, taskId: string, args: Record<string, unknown>) => { ok: boolean; value?: unknown; code?: string; error?: string }
        listAttachments: (board: unknown, taskId: string) => { ok: boolean; value?: Record<string, unknown> }
      }
    }>(services, "hermes-kanban-service")
    const created = (await service.execute("kanban_create", { title: "Artifact", assignee: "a" })) as Record<string, unknown>
    const taskId = String(created["id"] ?? "")
    const ticked = await service.store.tickDispatcher(undefined, Date.now())
    expect(ticked.ok).toBe(true)
    const shown = service.store.showTask(undefined, taskId)
    expect(shown.ok).toBe(true)
    const task = shown.value?.task ?? {}
    const completed = service.store.completeTask(undefined, taskId, {
      summary: "done",
      artifacts: ["report.txt"],
      run_id: String(task["current_run_id"] ?? ""),
      claim_epoch: Number(task["claim_epoch"] ?? 0),
    })
    expect(completed.ok).toBe(true)
    const listed = service.store.listAttachments(undefined, taskId)
    expect(listed.ok).toBe(true)
    const attachments = listed.value?.["attachments"] as Array<Record<string, unknown>>
    expect(attachments).toHaveLength(1)
    expect(attachments[0]!["filename"]).toBe("report.txt")
  })
})

// ---------------------------------------------------------------------------
// 5. Managed workers: real printf child spawn/stop
// ---------------------------------------------------------------------------

describe("w12 managed workers", () => {
  test("#given feature init with workerCommand printf #when spawning and stopping #then a real pid is recorded and stop lands terminal", async () => {
    const dir = freshDir("w12-managed-")
    const services = await initFeature(createHermesManagedWorkersFeature({ dataDir: dir, workerCommand: "printf" }), dir)
    const workers = svc<{
      spawnWorker: (input: { kind: string; sessionId: string }) => Promise<Record<string, unknown>>
      stopWorker: (executionId: string) => Promise<Record<string, unknown>>
      getWorker: (executionId: string) => Record<string, unknown> | null
    }>(services, "hermes-managed-workers")
    const spawned = await workers.spawnWorker({ kind: "cron", sessionId: "s1" })
    expect(spawned["ok"]).toBe(true)
    const record = spawned["value"] as Record<string, unknown>
    const executionId = String(record["execution_id"] ?? "")
    expect(executionId).not.toBe("")
    expect(typeof record["pid"]).toBe("number")
    expect(Number(record["pid"])).toBeGreaterThan(0)
    const stopped = await workers.stopWorker(executionId)
    expect(stopped["ok"]).toBe(true)
    const after = workers.getWorker(executionId)
    expect(after?.["status"]).toBe("terminal")
  })
})

// ---------------------------------------------------------------------------
// 6. API server defaults: gate turn, episodic recall, cron jobs door
// ---------------------------------------------------------------------------

describe("w12 api server defaults", () => {
  test("#given cron-engine and episodic stubs in services #when chat completions run #then gate answers with recall context and jobs routes reach the cron service", async () => {
    const dir = freshDir("w12-api-")
    const rec = recordingClient("api answer")
    const gate = new PromptGate(rec.client)
    const services = new Map<string, unknown>([
      [
        "hermes-episodic-search",
        {
          recall: async (_request: unknown) => [{ snippet: "memo-snip" }],
        },
      ],
    ])
    await initFeature(createHermesCronEngineFeature(), dir, { services, promptGate: gate })
    await initFeature(createHermesApiServerFeature(), dir, { services, promptGate: gate })
    const api = svc<{
      handle: (req: { method: string; path: string; body?: Record<string, unknown> }) => Promise<{ status: number; body: unknown }>
    }>(services, "hermes-api-server")

    const chat = await api.handle({
      method: "POST",
      path: "/v1/chat/completions",
      body: { model: "test-model", messages: [{ role: "user", content: "hello there" }] },
    })
    expect(chat.status).toBe(200)
    const body = chat.body as Record<string, unknown>
    const choices = body["choices"] as Array<Record<string, unknown>>
    const message = choices[0]!["message"] as Record<string, unknown>
    expect(message["content"]).toBe("api answer")
    expect(rec.prompts).toHaveLength(1)
    const promptText = String((rec.prompts[0]!.body["parts"] as Array<Record<string, unknown>>)[0]?.["text"] ?? "")
    expect(promptText).toContain("memo-snip")
    expect(promptText).toContain("hello there")

    const created = await api.handle({
      method: "POST",
      path: "/api/jobs",
      body: { schedule: "every 10m", prompt: "api created job" },
    })
    expect(created.status).toBe(201)
    const listed = await api.handle({ method: "GET", path: "/api/jobs" })
    expect(listed.status).toBe(200)
    const listedBody = listed.body as Record<string, unknown>
    const jobs = listedBody["jobs"] as Array<Record<string, unknown>>
    expect(jobs).toHaveLength(1)
    expect(String(jobs[0]!["name"] ?? "")).toContain("api created job")
  })
})

// ---------------------------------------------------------------------------
// 7. Blueprint cron store from services
// ---------------------------------------------------------------------------

describe("w12 blueprint cron store", () => {
  test("#given a hermes-cron-store service #when init resolves it #then instantiate creates the job in that store", async () => {
    const dir = freshDir("w12-blueprint-")
    const home = join(dir, "hermes")
    const store = new HermesCronStore(home)
    const services = new Map<string, unknown>([["hermes-cron-store", store]])
    await initFeature(createHermesBlueprintsFeature({ dataDir: dir }), dir, { services })
    const service = svc<{
      instantiate: (key: string, values: Record<string, unknown>) => Promise<{ ok: boolean; value?: Record<string, unknown>; code?: string }>
    }>(services, "hermes-blueprints")
    const made = await service.instantiate("daily-briefing", {})
    expect(made.ok).toBe(true)
    const jobs = store.listJobs(true)
    expect(jobs.ok).toBe(true)
    if (jobs.ok) {
      expect(jobs.value).toHaveLength(1)
      expect(jobs.value[0]!.name).toBe("Daily briefing")
    }
  })
})

// ---------------------------------------------------------------------------
// 8 + 9. Skills hub: bundled source + gateway token env probe
// ---------------------------------------------------------------------------

function skillMd(name: string): string {
  return [
    "---",
    `name: ${name}`,
    "description: Does a useful thing.",
    "version: 1.0.0",
    "author: Test Author",
    "license: MIT",
    "platforms: [linux, macos, windows]",
    "---",
    "",
    `# ${name}`,
    "",
    "Body content here.",
    "",
  ].join("\n")
}

describe("w12 skills hub defaults", () => {
  test("#given feature init with no bundledSource #when listing bundled #then the shipped corpus resolves to entries", async () => {
    const dir = freshDir("w12-bundled-")
    const services = await initFeature(createHermesSkillsHubFeature(), dir)
    const hub = svc<{ listBundled: () => Array<{ name: string }> }>(services, "hermes-skills-hub")
    const entries = hub.listBundled()
    expect(entries.length).toBeGreaterThan(0)
    expect(entries.some((e) => e.name === "hermes-agent")).toBe(true)
  })

  test("#given HERMES_API_SERVER_KEY env present then absent #when listing gateway guides #then guides follow the token flags", async () => {
    const dir = freshDir("w12-token-")
    const payload = Buffer.from(JSON.stringify({ sub: "gate", flags: ["hosted-artifacts"] })).toString("base64url")
    process.env["HERMES_API_SERVER_KEY"] = `header.${payload}.sig`
    const grantedServices = await initFeature(createHermesSkillsHubFeature(), dir)
    const granted = svc<{ listGatewayGuides: () => Promise<Record<string, unknown>> }>(grantedServices, "hermes-skills-hub")
    const grantedList = await granted.listGatewayGuides()
    expect(grantedList["ok"]).toBe(true)
    const guides = grantedList["guides"] as Array<Record<string, unknown>>
    expect(guides).toHaveLength(1)
    expect(guides[0]!["slug"]).toBe("hosted-artifacts")

    delete process.env["HERMES_API_SERVER_KEY"]
    const absentServices = await initFeature(createHermesSkillsHubFeature(), dir)
    const absent = svc<{ listGatewayGuides: () => Promise<Record<string, unknown>> }>(absentServices, "hermes-skills-hub")
    const absentList = await absent.listGatewayGuides()
    expect(absentList["ok"]).toBe(true)
    expect(absentList["guides"]).toEqual([])
  })

  test("#given a memory-write-approve service #when authoring init wires it #then a skill_manage create applies", async () => {
    const dir = freshDir("w12-skillapprove-")
    const skillsDir = join(dir, "skills")
    const approvals: Array<Record<string, unknown>> = []
    const services = new Map<string, unknown>([
      [
        "hermes-memory-write-approve",
        async (input: Record<string, unknown>) => {
          approvals.push(input)
          return true
        },
      ],
    ])
    await initFeature(createHermesSkillsAuthoringFeature({ home: dir, skillsDir }), dir, { services })
    const authoring = svc<{ manage: (args: Record<string, unknown>) => Promise<Record<string, unknown>> }>(
      services,
      "hermes-skill-authoring-service",
    )
    const created = await authoring.manage({ operations: [{ action: "create", name: "approved-one", content: skillMd("approved-one") }] })
    expect(created["ok"]).toBe(true)
    expect(existsSync(join(skillsDir, "approved-one", "SKILL.md"))).toBe(true)
    expect(approvals).toHaveLength(1)
    expect(approvals[0]!["tool"]).toBe("skill_manage")
  })
})

// ---------------------------------------------------------------------------
// 10. Image managed gateway defaults
// ---------------------------------------------------------------------------

describe("w12 image managed gateway", () => {
  test("#given feature init with stub fetcher and secret resolver #when nous routes to fal and krea #then gateway hosts carry the nousresearch domain", async () => {
    const urls: string[] = []
    const fetcher: HermesHttpFetcher = async (req): Promise<HermesHttpResponse> => {
      urls.push(req.url)
      if (req.url.includes("/jobs/")) return { status: 200, json: { status: "completed", url: "https://cdn.example/k.png" } }
      if (req.method === "POST" && req.url.includes("/generate/images")) return { status: 200, json: { job_id: "job-1" } }
      return { status: 200, json: { data: [{ url: "https://cdn.example/f.png" }] } }
    }
    const dir = freshDir("w12-image-")
    const services = await initFeature(
      createHermesImageGenFeature({ fetcher, resolveSecret: async () => "managed-token" }),
      dir,
    )
    const image = svc<{ generate: (args: Record<string, unknown>) => Promise<Record<string, unknown>> }>(
      services,
      "hermes-image-generate-service",
    )
    const fal = await image.generate({ prompt: "a cat", provider: "nous", model: "flux-2-klein" })
    expect(fal["success"]).toBe(true)
    expect(urls[0]).toContain("https://fal-gateway.nousresearch.com/")
    expect(urls[0]).toContain("flux-2-klein")

    urls.length = 0
    const krea = await image.generate({ prompt: "a dog", provider: "nous", model: "krea-2-medium" })
    expect(krea["success"]).toBe(true)
    expect(urls[0]).toContain("https://krea-gateway.nousresearch.com/")
  })
})

// ---------------------------------------------------------------------------
// 12. File-backed stores survive re-instantiation
// ---------------------------------------------------------------------------

describe("w12 file-backed stores", () => {
  test("#given a muted chat #when the pipeline feature re-inits on the same dataDir #then the mute survives", async () => {
    const dir = freshDir("w12-kv-")
    const first = await initFeature(createHermesGatewayPipelineFeature(), dir)
    const pipelineA = svc<{ mutes: { setMuted: (p: string, platform: string, chat: string, muted: boolean, now: number) => Promise<void> } }>(
      first,
      "hermes-gateway-pipeline",
    )
    await pipelineA.mutes.setMuted("default", "telegram", "chat-1", true, 111)
    expect(existsSync(join(dir, "hermes", "gateway", "kv.json"))).toBe(true)

    const second = await initFeature(createHermesGatewayPipelineFeature(), dir)
    const pipelineB = svc<{ mutes: { isMuted: (p: string, platform: string, chat: string) => Promise<boolean> } }>(
      second,
      "hermes-gateway-pipeline",
    )
    expect(await pipelineB.mutes.isMuted("default", "telegram", "chat-1")).toBe(true)
    expect(await pipelineB.mutes.isMuted("default", "telegram", "chat-2")).toBe(false)
  })

  test("#given a synced roster #when the relay feature re-inits on the same dataDir #then roster and outbox survive", async () => {
    const dir = freshDir("w12-relay-")
    type Relay = {
      botRelay: {
        syncRoster: (entries: Array<Record<string, unknown>>) => Promise<void>
        roster: () => Promise<Array<Record<string, unknown>>>
        enqueueEnvelope: (input: { targetId: string; message: string; attribution: string }) => Promise<{ delivery_id: string }>
        drainOutbox: () => Promise<Array<Record<string, unknown>>>
      }
    }
    const first = await initFeature(createHermesRelayBotsFeature(), dir)
    const relayA = svc<Relay>(first, "hermes-relay-bots")
    await relayA.botRelay.syncRoster([{ id: "bot-1", online: true }])
    const queued = await relayA.botRelay.enqueueEnvelope({ targetId: "bot-1", message: "hi bot", attribution: "tester" })
    expect(queued.delivery_id).not.toBe("")

    const second = await initFeature(createHermesRelayBotsFeature(), dir)
    const relayB = svc<Relay>(second, "hermes-relay-bots")
    const roster = await relayB.botRelay.roster()
    expect(roster).toEqual([{ id: "bot-1", online: true }])
    const outbox = await relayB.botRelay.drainOutbox()
    expect(outbox).toHaveLength(1)
    expect(outbox[0]!["message"]).toBe("hi bot")
  })

  test("#given a recorded webhook receipt #when the webhooks feature re-inits on the same dataDir #then the receipt survives", async () => {
    const dir = freshDir("w12-webhooks-")
    type Webhooks = {
      receipts: {
        record: (receipt: Record<string, unknown>) => void
        has: (deliveryId: string) => boolean
      }
    }
    const first = await initFeature(createHermesWebhooksFeature(), dir)
    const hooksA = svc<Webhooks>(first, "hermes-webhooks")
    hooksA.receipts.record({ deliveryId: "d-1", routeName: "r", routeDigest: "x", receivedAtMs: 1, dispatched: true })
    expect(existsSync(join(dir, "hermes", "webhooks", "receipts.json"))).toBe(true)

    const second = await initFeature(createHermesWebhooksFeature(), dir)
    const hooksB = svc<Webhooks>(second, "hermes-webhooks")
    expect(hooksB.receipts.has("d-1")).toBe(true)
    expect(hooksB.receipts.has("d-2")).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// 13. Desktop bridge resolves the desktop-toolkit service
// ---------------------------------------------------------------------------

describe("w12 desktop bridge", () => {
  test("#given a desktop-toolkit stub service #when bridge init resolves it #then windows list through the stub runner", async () => {
    const dir = freshDir("w12-desktop-")
    const calls: string[] = []
    const services = new Map<string, unknown>([
      [
        "desktop-toolkit",
        {
          runner: async (command: string, _args: readonly string[]) => {
            calls.push(command)
            return { stdout: "0x01 0 host My Window\n", status: 0 }
          },
        },
      ],
    ])
    await initFeature(createHermesDesktopBridgeFeature(), dir, { services })
    const bridge = svc<{
      capabilities: () => { runnerConfigured: boolean }
      listWindows: () => Promise<Record<string, unknown>>
    }>(services, "hermes-desktop-bridge")
    expect(bridge.capabilities().runnerConfigured).toBe(true)
    const listed = await bridge.listWindows()
    expect(listed["ok"]).toBe(true)
    const windows = listed["windows"] as Array<Record<string, unknown>>
    expect(windows).toHaveLength(1)
    expect(windows[0]!["title"]).toBe("My Window")
    expect(calls).toEqual(["wmctrl"])
  })
})

// ---------------------------------------------------------------------------
// 14. Vision ffmpeg cropper on a lavfi-generated PNG
// ---------------------------------------------------------------------------

describe("w12 vision ffmpeg cropper", () => {
  test("#given a lavfi PNG #when cropped #then bytes change with png mime and region dims; absent ffmpeg refuses by exact name", async () => {
    const cropper = createHermesFfmpegCropper()
    const region = { x: 8, y: 8, width: 16, height: 16, x2: 24, y2: 24 }
    if (!binaryPresent("ffmpeg", "-version")) {
      const message = await rejectionOf(() => cropper({ bytes: new Uint8Array([1, 2, 3]), mimeType: "image/png", region }))
      expect(message).toContain("ffmpeg")
      return
    }
    const dir = freshDir("w12-crop-")
    const inputPath = join(dir, "input.png")
    const generated = spawnSync(
      "ffmpeg",
      ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=red:s=64x64:d=1", "-frames:v", "1", inputPath],
      { encoding: "utf8" },
    )
    expect(generated.status).toBe(0)
    const bytes = new Uint8Array(readFileSync(inputPath))
    const out = await cropper({ bytes, mimeType: "image/png", region })
    if (out instanceof Uint8Array) throw new Error("cropper must return a cropped image record")
    expect(out.mimeType).toBe("image/png")
    expect(out.width).toBe(16)
    expect(out.height).toBe(16)
    expect(out.bytes.byteLength).toBeGreaterThan(0)
    expect(out.bytes.byteLength).not.toBe(bytes.byteLength)
    expect(out.bytes[0]).toBe(0x89)
  })
})

// ---------------------------------------------------------------------------
// 15. Terminal device exec: exact-shape service only, remote-exec refused
// ---------------------------------------------------------------------------

describe("w12 terminal device exec", () => {
  test("#given a user-device-exec service #when the device backend runs #then grant and argv reach it; a remote-exec shaped service still refuses by name", async () => {
    const dir = freshDir("w12-device-")
    const seen: Array<Record<string, unknown>> = []
    const exactServices = new Map<string, unknown>([
      [
        "user-device-exec",
        {
          exec: async (input: Record<string, unknown>) => {
            seen.push(input)
            return { stdout: "dev-out", stderr: "", exitCode: 0 }
          },
        },
      ],
    ])
    await initFeature(
      createHermesTerminalBackendsFeature({ resolveSecret: async () => "grant-1" }),
      dir,
      { services: exactServices },
    )
    const exact = svc<{ deviceTerminal: (args: Record<string, unknown>) => Promise<Record<string, unknown>> }>(
      exactServices,
      "hermes-terminal-service",
    )
    const ran = await exact.deviceTerminal({ argv: ["true"] })
    expect(ran["ok"]).toBe(true)
    expect(String(ran["output"] ?? "")).toContain("dev-out")
    expect(seen).toHaveLength(1)
    expect(seen[0]!["argv"]).toEqual(["true"])
    expect(seen[0]!["grant"]).toBe("grant-1")

    const remoteServices = new Map<string, unknown>([
      ["remote-exec", { exec: async () => ({ ok: true, stdout: "remote-out" }) }],
    ])
    await initFeature(createHermesTerminalBackendsFeature({ resolveSecret: async () => "grant-1" }), dir, {
      services: remoteServices,
    })
    const remote = svc<{ deviceTerminal: (args: Record<string, unknown>) => Promise<Record<string, unknown>> }>(
      remoteServices,
      "hermes-terminal-service",
    )
    const refused = await remote.deviceTerminal({ argv: ["true"] })
    expect(refused["ok"]).toBe(false)
    expect(refused["code"]).toBe("hermes_terminal_device_exec_missing")
  })
})

describe("pyopen wake engine (real subprocess)", () => {
  test("#given generated sine wav #when pyopen engine detects #then boolean verdict from real openWakeWord run", async () => {
    const { createHermesPyOpenWakeEngine, createHermesSpeechCommandRunner } = await import("../src/kernel/local-runners.ts")
    const { mkdtempSync, rmSync } = await import("node:fs")
    const { join } = await import("node:path")
    const { tmpdir } = await import("node:os")
    const dir = mkdtempSync(join(tmpdir(), "hermes-wake-test-"))
    try {
      const runner = createHermesSpeechCommandRunner()
      const wav = join(dir, "sine.wav")
      const gen = await runner.run(["ffmpeg", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-ar", "16000", "-ac", "1", wav], { env: { PATH: process.env["PATH"] ?? "" } })
      expect(gen.exitCode).toBe(0)
      const engine = createHermesPyOpenWakeEngine(runner)
      const detected = await engine.detects({ path: wav, mimeType: "audio/wav" })
      expect(typeof detected).toBe("boolean")
      expect(detected).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 120_000)
})

describe("dashboard daemon (live loopback)", () => {
  test("#given env token #when dashboard serves #then unauthenticated 401, authenticated system/sessions/pages answer", async () => {
    const { startHermesDashboardDaemon } = await import("../src/daemon/hermes-dashboard.ts")
    const { mkdtempSync, rmSync } = await import("node:fs")
    const { join } = await import("node:path")
    const { tmpdir } = await import("node:os")
    const dir = mkdtempSync(join(tmpdir(), "hermes-dash-"))
    const daemon = startHermesDashboardDaemon({ dataDir: dir, env: { HERMES_DASHBOARD_TOKEN: "test-token-123" } })
    try {
      const noAuth = await fetch(`${daemon.url}/api/system`)
      expect(noAuth.status).toBe(401)
      const authed = await fetch(`${daemon.url}/api/system`, { headers: { Authorization: "Bearer test-token-123" } })
      expect(authed.status).toBe(200)
      const body = (await authed.json()) as Record<string, unknown>
      expect(body["service"]).toBe("hermes-dashboard")
      const page = await fetch(`${daemon.url}/sessions`, { headers: { Authorization: "Bearer test-token-123" } })
      expect(page.status).toBe(200)
      expect(await page.text()).toContain("Sessions")
      const sessions = await fetch(`${daemon.url}/api/sessions`, { headers: { Authorization: "Bearer test-token-123" } })
      expect(sessions.status).toBe(200)
    } finally {
      await daemon.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("sherpa + porcupine wake engines (real subprocess)", () => {
  test("#given sine wav #when sherpa engine detects #then boolean verdict from real sherpa-onnx inference", async () => {
    const { createHermesSherpaWakeEngine, createHermesSpeechCommandRunner } = await import("../src/kernel/local-runners.ts")
    const { mkdtempSync, rmSync } = await import("node:fs")
    const { join } = await import("node:path")
    const { tmpdir } = await import("node:os")
    const dir = mkdtempSync(join(tmpdir(), "hermes-sherpa-test-"))
    try {
      const runner = createHermesSpeechCommandRunner()
      const wav = join(dir, "sine.wav")
      const gen = await runner.run(["ffmpeg", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-ar", "16000", "-ac", "1", wav], { env: { PATH: process.env["PATH"] ?? "" } })
      expect(gen.exitCode).toBe(0)
      const engine = createHermesSherpaWakeEngine(runner)
      const detected = await engine.detects({ path: wav, mimeType: "audio/wav" })
      expect(typeof detected).toBe("boolean")
      expect(detected).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 300_000)

  test("#given no PICOVOICE_ACCESS_KEY #when porcupine engine detects #then named refusal without executing", async () => {
    const { createHermesPorcupineWakeEngine } = await import("../src/kernel/local-runners.ts")
    const saved = process.env["PICOVOICE_ACCESS_KEY"]
    delete process.env["PICOVOICE_ACCESS_KEY"]
    try {
      const engine = createHermesPorcupineWakeEngine()
      await expect(engine.detects({ bytesBase64: "AAAA", mimeType: "audio/wav" })).rejects.toThrow("PICOVOICE_ACCESS_KEY")
    } finally {
      if (saved !== undefined) process.env["PICOVOICE_ACCESS_KEY"] = saved
    }
  })
})

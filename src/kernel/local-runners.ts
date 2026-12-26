// Default local dep implementations wired by the lead at composition time
// (src/index.ts allMicroFeatures): global-fetch HTTP fetcher, argv-only
// subprocess runners (terminal + speech command), and the delegation child
// runner over the host session client. These are the ONLY spawn/fetch
// boundaries for Hermes features: every Hermes microlith receives them as
// injected deps, so feature code itself never spawns or fetches directly.
// shell is always false; env arrives pre-scrubbed from the W4 env builder.

import { spawn } from "node:child_process"
import type { HermesHttpFetcher, HermesHttpResponse } from "../features/hermes-image-gen.ts"
import type { HermesTerminalRunner, HermesTerminalRunnerHandle } from "../features/hermes-terminal-backends.ts"
import type { HermesSpeechCommandRunner } from "../features/hermes-speech.ts"
import type { HermesDelegateChildRunner } from "../features/hermes-delegation.ts"
import type { HermesMcpStdioRunner } from "../features/hermes-mcp-client.ts"

const DEFAULT_FETCH_TIMEOUT_MS = 30_000

/** Real fetcher over global fetch. Body objects JSON-encode; strings pass through. */
export function createHermesHttpFetcher(opts: { timeoutMs?: number } = {}): HermesHttpFetcher {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
  return async (req): Promise<HermesHttpResponse> => {
    const init: RequestInit = {
      method: req.method,
      headers: req.headers,
      signal: AbortSignal.timeout(timeoutMs),
    }
    if (req.body !== undefined && req.method !== "GET" && req.method !== "HEAD") {
      init.body = typeof req.body === "string" ? req.body : JSON.stringify(req.body)
    }
    const res = await fetch(req.url, init)
    const headers: Record<string, string> = {}
    res.headers.forEach((value, key) => {
      headers[key] = value
    })
    const text = await res.text()
    let json: unknown
    if (text !== "") {
      try {
        json = JSON.parse(text) as unknown
      } catch {
        json = undefined
      }
    }
    return { status: res.status, json, text, headers }
  }
}

interface SpawnCapture {
  exitCode: number
  stdout: string
  stderr: string
}

function spawnCapture(
  argv: readonly string[],
  opts: { env: Record<string, string>; cwd?: string; input?: string; timeoutMs?: number },
): Promise<SpawnCapture> {
  return new Promise((resolve, reject) => {
    const [command, ...args] = argv as [string, ...string[]]
    const child = spawn(command, args, {
      shell: false,
      env: opts.env,
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      stdio: ["pipe", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    let settled = false
    const timer =
      opts.timeoutMs !== undefined && opts.timeoutMs > 0
        ? setTimeout(() => {
            if (!settled) {
              settled = true
              child.kill("SIGKILL")
              reject(new Error(`hermes local runner: command timed out after ${opts.timeoutMs}ms: ${command}`))
            }
          }, opts.timeoutMs)
        : undefined
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk
    })
    child.on("error", (err) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      reject(err)
    })
    child.on("close", (code) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      resolve({ exitCode: code ?? -1, stdout, stderr })
    })
    if (opts.input !== undefined) child.stdin.write(opts.input)
    child.stdin.end()
  })
}

/** Terminal runner: long-lived handle over a spawned argv process (local/docker/ssh backends build the argv). */
export function createHermesTerminalRunner(): HermesTerminalRunner {
  return {
    spawn(argv, opts) {
      const [command, ...args] = argv as [string, ...string[]]
      const child = spawn(command, args, {
        shell: false,
        env: opts.env,
        ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
        stdio: ["pipe", "pipe", "pipe"],
      })
      let stdout = ""
      let stderr = ""
      let exitCode: number | null = null
      child.stdout.setEncoding("utf8")
      child.stderr.setEncoding("utf8")
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk
      })
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk
      })
      const closed = new Promise<number>((resolve) => {
        child.on("close", (code) => {
          exitCode = code ?? -1
          resolve(exitCode)
        })
        child.on("error", () => {
          if (exitCode === null) exitCode = -1
          resolve(exitCode)
        })
      })
      if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
        const timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs)
        timer.unref?.()
        void closed.then(() => clearTimeout(timer))
      }
      const handle: HermesTerminalRunnerHandle = {
        pid: child.pid ?? -1,
        read: async () => {
          await closed
          return { stdout, stderr, exitCode }
        },
        write: (data) => {
          child.stdin.write(data)
        },
        kill: (signal) => {
          child.kill((signal as NodeJS.Signals | undefined) ?? "SIGTERM")
        },
        wait: async () => ({ exitCode: await closed }),
      }
      return handle
    },
  }
}

/** Speech command runner: one-shot argv capture for edge-tts / piper / whisper-style binaries. */
export function createHermesSpeechCommandRunner(): HermesSpeechCommandRunner {
  return {
    run: async (argv, opts) => spawnCapture(argv, { env: opts.env, input: opts.input }),
  }
}

function recordOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function textOfPromptResult(result: unknown): string {
  const root = recordOf(result)
  const parts = Array.isArray(root["parts"]) ? root["parts"] : Array.isArray(recordOf(root["data"])["parts"]) ? (recordOf(root["data"])["parts"] as unknown[]) : []
  const texts: string[] = []
  for (const part of parts) {
    const rec = recordOf(part)
    if (typeof rec["text"] === "string") texts.push(rec["text"])
  }
  if (texts.length > 0) return texts.join("\n")
  if (typeof root["content"] === "string") return root["content"]
  if (typeof root["text"] === "string") return root["text"]
  return ""
}

/**
 * Delegation child runner over the PromptGate child-prompt sanctioned
 * route: the gate creates a fresh child session and prompts it. Never
 * injection into a live parent session (that stays PromptGate.inject).
 */
export interface HermesChildPromptGate {
  createAndPromptChild?(input: {
    title?: string
    metadata?: Record<string, unknown>
    text: string
    signal?: AbortSignal
  }): Promise<unknown>
}

export function createHermesDelegateChildRunner(gate: HermesChildPromptGate): HermesDelegateChildRunner {
  return async (input) => {
    if (typeof gate.createAndPromptChild !== "function") {
      return {
        status: "error",
        error: "hermes_delegation_host_create_missing: host PromptGate child prompt is unavailable; delegate_task cannot spawn a child in this runtime",
      }
    }
    try {
      const promptText = input.context ? `${input.goal}\n\n${input.context}` : input.goal
      const result = await gate.createAndPromptChild({
        title: `hermes-delegate:${input.role}`,
        metadata: { hermesDelegationId: input.delegationId, parentSessionId: input.parentSessionId },
        text: promptText,
        signal: input.signal,
      })
      if (input.isCancelled()) return { status: "interrupted", error: "delegate child cancelled" }
      const output = textOfPromptResult(result)
      return { status: "completed", output, summary: output !== "" ? output : undefined, exitReason: "completed" }
    } catch (err) {
      return { status: "error", error: err instanceof Error ? err.message : String(err) }
    }
  }
}

/** MCP stdio runner: line-buffered JSON-RPC over a spawned argv process. */
export function createHermesMcpStdioRunner(): HermesMcpStdioRunner {
  return {
    async spawn(argv, opts) {
      const [command, ...args] = argv as [string, ...string[]]
      const child = spawn(command, args, {
        shell: false,
        env: opts.env,
        ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
        stdio: ["pipe", "pipe", "pipe"],
      })
      const buffered: string[] = []
      const waiters: Array<(line: string) => void> = []
      let partial = ""
      child.stdout.setEncoding("utf8")
      child.stdout.on("data", (chunk: string) => {
        partial += chunk
        let idx = partial.indexOf("\n")
        while (idx >= 0) {
          const line = partial.slice(0, idx).trim()
          partial = partial.slice(idx + 1)
          if (line !== "") {
            const waiter = waiters.shift()
            if (waiter) waiter(line)
            else buffered.push(line)
          }
          idx = partial.indexOf("\n")
        }
      })
      return {
        pid: child.pid ?? -1,
        send: (line) => {
          child.stdin.write(`${line}\n`)
        },
        nextLine: async () => {
          const ready = buffered.shift()
          if (ready !== undefined) return ready
          return new Promise<string>((resolve) => {
            waiters.push(resolve)
          })
        },
        close: () => {
          child.stdin.end()
          child.kill("SIGTERM")
        },
      }
    },
  }
}

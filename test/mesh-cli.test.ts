// given / when / then
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runMeshCli, type MeshCliDeps, type MeshRunResult, type MeshRunner } from "../src/cli/mesh.ts"
import { saveRegistry } from "../src/daemon/registry.ts"
import { meshRosterPath, type MeshHostProbe } from "../src/features/mesh-pairing.ts"

const SENTINEL_SECRET = "pairing-sentinel-secret-7f3a"
const JOIN_SENTINEL = "join-sentinel-code-9b2c"
const PUBKEY_SENTINEL = "registry-pubkey-sentinel-value"
const ROSTER_TOKEN_SENTINEL = "roster-token-sentinel-value"
const RAW_FINGERPRINT = "a1b2c3d4e5f60718"
const ENROLLED_AT = "2026-12-13T00:00:00.000Z"

const absentHost: MeshHostProbe = () => ({ present: false })
const presentHost: MeshHostProbe = () => ({ present: true, path: "/fake/bin/doriface-host", version: "doriface-host 9.9.9" })

interface CapturedCall {
  command: string
  args: string[]
  input: string
}

function recordingRunner(calls: CapturedCall[], result: MeshRunResult = { status: 0, stdout: "", stderr: "" }): MeshRunner {
  return (command, args, options) => {
    calls.push({ command, args: [...args], input: options.input })
    return result
  }
}

describe("mesh CLI status (non-TTY)", () => {
  let agentDir = ""

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "omo-port-mesh-cli-"))
  })

  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true })
  })

  test("#given an absent doriface-host probe and no TTY #when mesh status runs #then exit 0 with a degraded line naming the binary", () => {
    // given
    const deps: MeshCliDeps = { isTTY: false, agentDir, hostProbe: absentHost }

    // when
    const result = runMeshCli(["status"], deps)

    // then
    expect(result.code).toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh status: degraded")
    expect(out).toContain("degraded: doriface-host binary not found on PATH")
    expect(out).toContain("doriface-host is installed (upstream installer)")
    expect(out).toContain("mesh: 0 device(s) enrolled in daemon registry")
    expect(out).toContain("mesh: 0 roster record(s) at")
  })

  test("#given a present doriface-host probe and no TTY #when mesh status runs #then exit 0 reporting present path and version", () => {
    // given
    const deps: MeshCliDeps = { isTTY: false, agentDir, hostProbe: presentHost }

    // when
    const result = runMeshCli(["status"], deps)

    // then
    expect(result.code).toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh status: ok")
    expect(out).toContain("doriface-host: present at /fake/bin/doriface-host")
    expect(out).toContain("(version doriface-host 9.9.9)")
    expect(out).not.toContain("degraded")
  })

  test("#given a seeded registry and roster #when mesh status runs #then device and grouped-fingerprint roster lines print without pubkeys or roster tokens", () => {
    // given
    saveRegistry(agentDir, [
      {
        deviceID: "dev-1",
        name: "laptop",
        host: "laptop.local",
        pubkey: PUBKEY_SENTINEL,
        enrolledAt: ENROLLED_AT,
        lastSeenAt: "2026-12-13T01:00:00.000Z",
      },
    ])
    mkdirSync(join(agentDir, "mesh"), { recursive: true })
    writeFileSync(
      meshRosterPath(agentDir),
      `${JSON.stringify({ deviceID: "dev-1", fingerprint: RAW_FINGERPRINT, status: "paired", token: ROSTER_TOKEN_SENTINEL })}\n`,
      "utf8",
    )
    const deps: MeshCliDeps = { isTTY: false, agentDir, hostProbe: absentHost }

    // when
    const result = runMeshCli(["status"], deps)

    // then
    expect(result.code).toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh: 1 device(s) enrolled in daemon registry")
    expect(out).toContain("device dev-1:")
    expect(out).toContain("name: laptop")
    expect(out).toContain("host: laptop.local")
    expect(out).toContain("lastSeen: 2026-12-13T01:00:00.000Z")
    expect(out).toContain("mesh: 1 roster record(s) at")
    expect(out).toContain("roster dev-1: fingerprint a1b2 c3d4 e5f6 0718 status: paired")
    expect(out).not.toContain(PUBKEY_SENTINEL)
    expect(out).not.toContain("pubkey")
    expect(out).not.toContain(ROSTER_TOKEN_SENTINEL)
    expect(out).not.toContain(RAW_FINGERPRINT)
  })

  test("#given a throwing host probe #when mesh status runs #then exit 0 degraded naming the binary, never a crash", () => {
    // given
    const throwing: MeshHostProbe = () => {
      throw new Error("spawn exploded")
    }
    const deps: MeshCliDeps = { agentDir, hostProbe: throwing }

    // when
    const result = runMeshCli(["status"], deps)

    // then
    expect(result.code).toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh status: degraded")
    expect(out).toContain("doriface-host presence probe failed: spawn exploded")
  })

  test("#given a literal leading mesh token in argv #when runMeshCli runs #then it strips the token and still dispatches status", () => {
    // given
    const deps: MeshCliDeps = { isTTY: false, agentDir, hostProbe: absentHost }

    // when
    const result = runMeshCli(["mesh", "status"], deps)

    // then
    expect(result.code).toBe(0)
    expect(result.lines.join("\n")).toContain("mesh status: degraded")
  })
})

describe("mesh CLI ceremonies TTY gate", () => {
  let agentDir = ""

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "omo-port-mesh-cli-"))
  })

  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true })
  })

  test("#given no TTY #when mesh pair runs #then TTY refusal transcript, nonzero exit, and neither runner nor secret reader is invoked", () => {
    // given
    const calls: CapturedCall[] = []
    let secretReads = 0
    const deps: MeshCliDeps = {
      isTTY: false,
      agentDir,
      runner: recordingRunner(calls),
      readSecretLine: () => {
        secretReads += 1
        return SENTINEL_SECRET
      },
    }

    // when
    const result = runMeshCli(["pair"], deps)

    // then
    expect(result.code).toBe(1)
    expect(result.code).not.toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("TTY required")
    expect(out).toContain("omo-port mesh pair in a terminal")
    expect(out).not.toContain(SENTINEL_SECRET)
    expect(calls).toEqual([])
    expect(secretReads).toBe(0)
  })

  test("#given no TTY #when mesh join and mesh revoke run #then both refuse TTY-required and the runner is never invoked", () => {
    // given
    const calls: CapturedCall[] = []
    const deps: MeshCliDeps = {
      isTTY: false,
      agentDir,
      runner: recordingRunner(calls),
      readSecretLine: () => JOIN_SENTINEL,
    }

    // when
    const join = runMeshCli(["join"], deps)
    const revoke = runMeshCli(["revoke", "dev-1"], deps)

    // then
    expect(join.code).toBe(1)
    expect(join.lines.join("\n")).toContain("TTY required")
    expect(join.lines.join("\n")).toContain("omo-port mesh join in a terminal")
    expect(revoke.code).toBe(1)
    expect(revoke.lines.join("\n")).toContain("TTY required")
    expect(revoke.lines.join("\n")).toContain("omo-port mesh revoke in a terminal")
    expect(calls).toEqual([])
  })

  test("#given an unknown mesh subcommand #when runMeshCli runs #then usage refusal naming the mesh verbs and no runner invocation", () => {
    // given
    const calls: CapturedCall[] = []
    const deps: MeshCliDeps = { isTTY: true, agentDir, runner: recordingRunner(calls) }

    // when
    const result = runMeshCli(["bogus"], deps)

    // then
    expect(result.code).toBe(1)
    const out = result.lines.join("\n")
    expect(out).toContain("unknown mesh subcommand: bogus")
    expect(out).toContain("mesh status|pair|join|revoke")
    expect(calls).toEqual([])
  })
})

describe("mesh CLI pair ceremony with TTY", () => {
  let agentDir = ""

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "omo-port-mesh-cli-"))
  })

  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true })
  })

  test("#given a TTY and a fake runner #when mesh pair --device --name runs #then argv shape is pair flags only, the sentinel secret rides stdin only, and no line echoes it", () => {
    // given
    const calls: CapturedCall[] = []
    const prompts: string[] = []
    const deps: MeshCliDeps = {
      isTTY: true,
      agentDir,
      runner: recordingRunner(calls),
      readSecretLine: (prompt) => {
        prompts.push(prompt)
        return SENTINEL_SECRET
      },
    }

    // when
    const result = runMeshCli(["pair", "--device", "dev-1", "--name", "Phone"], deps)

    // then
    expect(result.code).toBe(0)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain("pairing secret")
    expect(calls).toHaveLength(1)
    expect(calls[0]?.command).toBe("doriface-host")
    expect(calls[0]?.args).toEqual(["pair", "--device", "dev-1", "--name", "Phone"])
    expect(calls[0]?.args.join(" ")).not.toContain(SENTINEL_SECRET)
    expect(calls[0]?.input).toBe(`${SENTINEL_SECRET}\n`)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh pair: paired")
    expect(out).toContain("mesh pair deviceID: dev-1")
    expect(out).not.toContain(SENTINEL_SECRET)
  })

  test("#given a TTY and a fake runner returning an ENOENT-style error #when mesh pair runs #then refusal names doriface-host and echoes no secret", () => {
    // given
    const calls: CapturedCall[] = []
    const deps: MeshCliDeps = {
      isTTY: true,
      agentDir,
      runner: recordingRunner(calls, {
        status: null,
        stdout: "",
        stderr: "",
        error: new Error("spawnSync doriface-host ENOENT"),
      }),
      readSecretLine: () => SENTINEL_SECRET,
    }

    // when
    const result = runMeshCli(["pair"], deps)

    // then
    expect(result.code).toBe(1)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.command).toBe("doriface-host")
    const out = result.lines.join("\n")
    expect(out).toContain("mesh pair: refused")
    expect(out).toContain("doriface-host")
    expect(out).toContain("binary unavailable")
    expect(out).not.toContain(SENTINEL_SECRET)
  })

  test("#given a TTY and a throwing fake runner #when mesh pair runs #then refusal names doriface-host and echoes no secret", () => {
    // given
    const deps: MeshCliDeps = {
      isTTY: true,
      agentDir,
      runner: () => {
        throw new Error("doriface-host not found on PATH")
      },
      readSecretLine: () => SENTINEL_SECRET,
    }

    // when
    const result = runMeshCli(["pair"], deps)

    // then
    expect(result.code).toBe(1)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh pair: refused")
    expect(out).toContain("doriface-host")
    expect(out).not.toContain(SENTINEL_SECRET)
  })

  test("#given host stderr echoing the entered secret on a nonzero exit #when mesh pair runs #then the detail line redacts the sentinel", () => {
    // given
    const calls: CapturedCall[] = []
    const deps: MeshCliDeps = {
      isTTY: true,
      agentDir,
      runner: recordingRunner(calls, {
        status: 2,
        stdout: "",
        stderr: `host rejected pairing material ${SENTINEL_SECRET} badly`,
      }),
      readSecretLine: () => SENTINEL_SECRET,
    }

    // when
    const result = runMeshCli(["pair"], deps)

    // then
    expect(result.code).toBe(1)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh pair: refused")
    expect(out).toContain("doriface-host pair exited 2")
    expect(out).toContain("[redacted]")
    expect(out).not.toContain(SENTINEL_SECRET)
  })

  test("#given a secret-looking CLI flag #when mesh pair runs on a TTY #then secret-in-args refusal, no runner call, no secret read, and no echo of the value", () => {
    // given
    const calls: CapturedCall[] = []
    let secretReads = 0
    const deps: MeshCliDeps = {
      isTTY: true,
      agentDir,
      runner: recordingRunner(calls),
      readSecretLine: () => {
        secretReads += 1
        return SENTINEL_SECRET
      },
    }

    // when / then
    for (const argv of [
      ["pair", "--secret", SENTINEL_SECRET],
      ["pair", "--code", SENTINEL_SECRET],
      ["pair", `--token=${SENTINEL_SECRET}`],
    ]) {
      const result = runMeshCli(argv, deps)
      expect(result.code).toBe(1)
      expect(result.lines).toEqual(["secret refused in CLI args; use interactive prompt"])
      expect(result.lines.join("\n")).not.toContain(SENTINEL_SECRET)
    }
    expect(calls).toEqual([])
    expect(secretReads).toBe(0)
  })

  test("#given a TTY but an empty secret line #when mesh pair runs #then refusal before any runner invocation", () => {
    // given
    const calls: CapturedCall[] = []
    const deps: MeshCliDeps = {
      isTTY: true,
      agentDir,
      runner: recordingRunner(calls),
      readSecretLine: () => "",
    }

    // when
    const result = runMeshCli(["pair"], deps)

    // then
    expect(result.code).toBe(1)
    expect(result.lines.join("\n")).toContain("pairing secret empty")
    expect(calls).toEqual([])
  })

  test("#given a TTY but no injected secret reader #when mesh pair runs #then refusal naming stdin and no runner invocation", () => {
    // given
    const calls: CapturedCall[] = []
    const deps: MeshCliDeps = { isTTY: true, agentDir, runner: recordingRunner(calls) }

    // when
    const result = runMeshCli(["pair"], deps)

    // then
    expect(result.code).toBe(1)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh pair: refused")
    expect(out).toContain("stdin")
    expect(out).not.toContain(SENTINEL_SECRET)
    expect(calls).toEqual([])
  })
})

describe("mesh CLI join and revoke ceremonies with TTY", () => {
  let agentDir = ""

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "omo-port-mesh-cli-"))
  })

  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true })
  })

  test("#given a TTY and a fake runner #when mesh join runs #then argv is the join verb, the join code rides stdin only, and no line echoes it", () => {
    // given
    const calls: CapturedCall[] = []
    const prompts: string[] = []
    const deps: MeshCliDeps = {
      isTTY: true,
      agentDir,
      runner: recordingRunner(calls),
      readSecretLine: (prompt) => {
        prompts.push(prompt)
        return JOIN_SENTINEL
      },
    }

    // when
    const result = runMeshCli(["join"], deps)

    // then
    expect(result.code).toBe(0)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain("join code")
    expect(calls).toHaveLength(1)
    expect(calls[0]?.command).toBe("doriface-host")
    expect(calls[0]?.args).toEqual(["join"])
    expect(calls[0]?.args.join(" ")).not.toContain(JOIN_SENTINEL)
    expect(calls[0]?.input).toBe(`${JOIN_SENTINEL}\n`)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh join: joined")
    expect(out).not.toContain(JOIN_SENTINEL)
  })

  test("#given a TTY and a fake runner #when mesh revoke <deviceID> runs #then argv revokes that device, no secret is read, and stdin stays empty", () => {
    // given
    const calls: CapturedCall[] = []
    let secretReads = 0
    const deps: MeshCliDeps = {
      isTTY: true,
      agentDir,
      runner: recordingRunner(calls),
      readSecretLine: () => {
        secretReads += 1
        return SENTINEL_SECRET
      },
    }

    // when
    const result = runMeshCli(["revoke", "dev-1"], deps)

    // then
    expect(result.code).toBe(0)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.command).toBe("doriface-host")
    expect(calls[0]?.args).toEqual(["revoke", "dev-1"])
    expect(calls[0]?.input).toBe("")
    expect(secretReads).toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh revoke: revoked")
    expect(out).toContain("mesh revoke deviceID: dev-1")
    expect(out).not.toContain(SENTINEL_SECRET)
  })

  test("#given a TTY but no deviceID #when mesh revoke runs #then refusal naming the missing deviceID and no runner invocation", () => {
    // given
    const calls: CapturedCall[] = []
    const deps: MeshCliDeps = { isTTY: true, agentDir, runner: recordingRunner(calls) }

    // when
    const result = runMeshCli(["revoke"], deps)

    // then
    expect(result.code).toBe(1)
    const out = result.lines.join("\n")
    expect(out).toContain("mesh revoke: refused")
    expect(out).toContain("deviceID required")
    expect(calls).toEqual([])
  })
})

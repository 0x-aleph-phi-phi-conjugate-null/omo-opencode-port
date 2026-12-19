import { access, readFile } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { applyToolOutputText, toolOutputText } from "../kernel/tool-output-text.ts"

// Directory README injector (upstream hooks/directory-readme-injector):
// after a `read`, append the README.md of the file's directory chain (root
// first) to the tool output, once per directory per session. Ported
// 2026-12-18 including upstream's parallel-read dedup fix (3fde0a87ec):
// a directory is reserved in the session cache BEFORE its README is read,
// so concurrent reads cannot inject it twice; a failed read releases the
// reservation. One documented simplification: upstream truncates via a
// model-context-aware dynamic truncator; the port caps at a fixed size
// with the same truncation notice.

const README_FILENAME = "README.md"
const MAX_INJECTED_CHARS = 6000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function strField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === "string" && value.length > 0 ? value : undefined
}

export function resolveReadmeFilePath(rootDirectory: string, path: string): string | null {
  if (!path) return null
  return isAbsolute(path) ? path : resolve(rootDirectory, path)
}

/** README.md at startDir and each ancestor up to rootDir inclusive, root first. */
export async function findReadmeMdUp(input: {
  startDir: string
  rootDir: string
}): Promise<string[]> {
  const found: string[] = []
  let current = input.startDir
  for (;;) {
    const readmePath = join(current, README_FILENAME)
    try {
      await access(readmePath)
      found.push(readmePath)
    } catch {
      // no README at this level; keep walking
    }
    if (current === input.rootDir) break
    const parent = dirname(current)
    if (parent === current) break
    if (!parent.startsWith(input.rootDir)) break
    current = parent
  }
  return found.reverse()
}

export function createDirectoryReadmeInjectorFeature(): MicroFeature {
  return defineFeature({
    name: "directory-readme-injector",
    apiVersion: 1,
    init(ctx: FeatureContext) {
      const sessionCaches = new Map<string, Set<string>>()
      const rootDir = ctx.paths?.projectDir ?? ctx.location?.directory ?? process.cwd()
      const storageKey = (sessionID: string) => `directory-readme:${sessionID}`

      const loadCache = async (sessionID: string): Promise<Set<string>> => {
        const existing = sessionCaches.get(sessionID)
        if (existing) return existing
        const loaded = new Set<string>()
        sessionCaches.set(sessionID, loaded)
        if (ctx.storage) {
          try {
            const stored = await ctx.storage.get(storageKey(sessionID))
            if (Array.isArray(stored)) {
              for (const entry of stored) if (typeof entry === "string") loaded.add(entry)
            }
          } catch {
            // in-memory floor stands
          }
          // A concurrent caller may have populated the cache while storage
          // loaded; keep the identity the first caller holds.
          const current = sessionCaches.get(sessionID)
          if (current && current !== loaded) return current
        }
        return loaded
      }

      const clearSession = async (sessionID: string): Promise<void> => {
        sessionCaches.delete(sessionID)
        if (ctx.storage) {
          try {
            await ctx.storage.delete(storageKey(sessionID))
          } catch {
            // memory cleared either way
          }
        }
      }

      return {
        hooks: [
          {
            slot: "tool.after",
            mode: "open",
            handler: async (...args: unknown[]) => {
              const input = isRecord(args[0]) ? args[0] : {}
              const output = isRecord(args[1]) ? args[1] : undefined
              if (!output) return
              if (strField(input, "tool")?.toLowerCase() !== "read") return
              const sessionID = strField(input, "sessionID")
              const title = strField(output, "title") ?? ""
              if (!sessionID) return
              // V1 hosts carry the path in output.title; V2 bridges carry it
              // in the tool args (output.title there is the generic tool
              // label). Prefer args; title only when it looks like a path.
              const toolArgs = isRecord(input["args"]) ? input["args"] : undefined
              const argsPath = toolArgs
                ? (strField(toolArgs, "path") ?? strField(toolArgs, "filePath") ?? strField(toolArgs, "file_path"))
                : undefined
              const filePath = argsPath ?? (title.includes("/") || title.includes("\\") ? title : undefined)
              if (!filePath) return
              const resolved = resolveReadmeFilePath(rootDir, filePath)
              if (!resolved) return

              const cache = await loadCache(sessionID)
              const readmePaths = await findReadmeMdUp({ startDir: dirname(resolved), rootDir })
              // Reserve every directory up front: parallel reads dedupe on
              // the reservation, not on post-read completion (upstream fix).
              const fresh = readmePaths.filter((p) => !cache.has(dirname(p)))
              for (const p of fresh) cache.add(dirname(p))
              if (fresh.length === 0) return

              let dirty = false
              for (const readmePath of fresh) {
                const readmeDir = dirname(readmePath)
                try {
                  const content = await readFile(readmePath, "utf-8")
                  if (sessionCaches.get(sessionID) !== cache) return
                  const truncated = content.length > MAX_INJECTED_CHARS
                  const result = truncated ? content.slice(0, MAX_INJECTED_CHARS) : content
                  const notice = truncated
                    ? `\n\n[Note: Content was truncated to save context window space. For full context, please read the file directly: ${readmePath}]`
                    : ""
                  applyToolOutputText(
                    output,
                    `${toolOutputText(output["output"])}\n\n[Project README: ${readmePath}]\n${result}${notice}`,
                  )
                  dirty = true
                } catch (error) {
                  cache.delete(readmeDir)
                  ctx.log("[directory-readme-injector] Skipped README injection after read failure", {
                    sessionID,
                    readmePath,
                    error: error instanceof Error ? error.message : String(error),
                  })
                }
              }
              if (dirty && ctx.storage && sessionCaches.get(sessionID) === cache) {
                try {
                  await ctx.storage.set(storageKey(sessionID), [...cache])
                } catch {
                  // in-memory cache stands
                }
              }
            },
          },
          {
            slot: "event",
            mode: "open",
            handler: async (...args: unknown[]) => {
              const input = isRecord(args[0]) ? args[0] : {}
              const event = isRecord(input["event"]) ? input["event"] : undefined
              if (!event) return
              const type = strField(event, "type")
              if (type !== "session.deleted" && type !== "session.compacted") return
              const props = isRecord(event["properties"]) ? event["properties"] : undefined
              const info = props && isRecord(props["info"]) ? props["info"] : undefined
              const sessionID =
                (props ? strField(props, "sessionID") : undefined) ??
                (info ? strField(info, "id") : undefined)
              if (sessionID) await clearSession(sessionID)
            },
          },
        ],
      }
    },
  })
}

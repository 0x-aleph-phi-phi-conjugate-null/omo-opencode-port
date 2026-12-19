// Tool output text across host shapes: V1 handlers see output.output as a
// string; V2 read results arrive as {content:[{type:"text",text}]} records
// (or bare part arrays). These helpers read the display text from any shape
// and write an updated display text back in the SAME shape (in place for
// records/arrays), so tool.after appenders work on both hosts without
// replacing the host result object with a bare string.

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function textOfParts(parts: unknown[]): string {
  return parts
    .map((part) => (isRecord(part) && typeof part["text"] === "string" ? part["text"] : ""))
    .join("")
}

export function toolOutputText(value: unknown): string {
  if (typeof value === "string") return value
  if (Array.isArray(value)) return textOfParts(value)
  if (isRecord(value) && Array.isArray(value["content"])) return textOfParts(value["content"])
  return ""
}

function applyToParts(parts: unknown[], text: string): void {
  const first = parts.find(
    (part) => isRecord(part) && typeof part["text"] === "string",
  ) as Record<string, unknown> | undefined
  try {
    if (first) first["text"] = text
    else parts.unshift({ type: "text", text })
  } catch {
    // host parts are read-only; the append is lost rather than fatal
  }
}

/** Write updated display text back into a tool.after output record, in its original shape. */
export function applyToolOutputText(output: Record<string, unknown>, text: string): void {
  const current = output["output"]
  if (typeof current === "string") {
    output["output"] = text
    return
  }
  if (Array.isArray(current)) {
    applyToParts(current, text)
    return
  }
  if (isRecord(current) && Array.isArray(current["content"])) {
    applyToParts(current["content"], text)
    return
  }
  output["output"] = text
}

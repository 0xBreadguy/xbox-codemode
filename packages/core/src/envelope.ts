import { extractFirstHResultFromText } from "./hresult.js";
import { redactSecrets } from "./policy.js";
import type { XboxErrorEnvelope } from "./types.js";

export function isXboxErrorEnvelope(value: unknown): value is XboxErrorEnvelope {
  return (
    typeof value === "object" &&
    value !== null &&
    "source" in value &&
    "code" in value &&
    "message" in value
  );
}

export function normalizeError(
  err: unknown,
  fallbackSource: XboxErrorEnvelope["source"] = "sandbox",
): XboxErrorEnvelope {
  if (isXboxErrorEnvelope(err)) {
    const enriched = { ...err };
    if (!enriched.hresult) {
      enriched.hresult = extractFirstHResultFromText(`${enriched.message} ${enriched.stderrTail ?? ""}`);
    }
    return enriched;
  }
  const message =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : JSON.stringify(err ?? "Unknown error");
  const hresult = extractFirstHResultFromText(message);
  return {
    source: fallbackSource,
    code: err instanceof Error && err.name !== "Error" ? err.name : "EXECUTION_ERROR",
    message: String(redactSecrets(message)),
    ...(hresult ? { hresult } : {}),
  };
}

/**
 * In-memory spill-over store so large sandbox outputs can be truncated cleanly
 * while letting the agent filter/slice them in a follow-up `execute` call via `results.get(id)`.
 */
export class ResultSpillStore {
  private readonly items = new Map<string, unknown>();
  private readonly order: string[] = [];
  private counter = 0;

  constructor(private readonly maxEntries = 24) {}

  save(value: unknown): string {
    const id = `res_${++this.counter}`;
    this.items.set(id, value);
    this.order.push(id);
    while (this.order.length > this.maxEntries) {
      const oldest = this.order.shift();
      if (oldest) this.items.delete(oldest);
    }
    return id;
  }

  get(id: string): unknown {
    return this.items.get(id);
  }
}

export interface FormatOutputOptions {
  maxTokens?: number;
  spillStore?: ResultSpillStore;
  logs?: string[];
}

const CHARS_PER_TOKEN = 4;

export function formatToolOutput(value: unknown, opts: FormatOutputOptions = {}): string {
  const maxTokens = opts.maxTokens ?? 6000;
  const maxChars = Math.max(1000, maxTokens * CHARS_PER_TOKEN);
  const safeValue = redactSecrets(value);
  const logs = opts.logs && opts.logs.length > 0 ? capLogs(opts.logs, 4000) : undefined;

  const payload = logs ? { result: safeValue, logs } : safeValue;
  const serialized = safeJsonStringify(payload);
  if (serialized.length <= maxChars) {
    return serialized;
  }

  const resultId = opts.spillStore ? opts.spillStore.save(safeValue) : undefined;
  const summary: Record<string, unknown> = {
    truncated: true,
    totalChars: serialized.length,
    approxTokens: Math.ceil(serialized.length / CHARS_PER_TOKEN),
    shape: describeShape(safeValue),
    head: serialized.slice(0, Math.min(maxChars - 600, 12000)),
    ...(resultId
      ? {
          resultId,
          hint: `Output exceeded ~${maxTokens} tokens. Use results.get("${resultId}") in your next call to filter/slice without re-fetching.`,
        }
      : {
          hint: `Output exceeded ~${maxTokens} tokens. Filter or project fewer fields inside your script.`,
        }),
  };
  if (logs) summary.logs = logs;
  return safeJsonStringify(summary);
}

function capLogs(logs: string[], maxChars: number): string[] {
  const out: string[] = [];
  let used = 0;
  for (const line of logs) {
    const clean = String(redactSecrets(line));
    if (used + clean.length > maxChars) {
      out.push(`... [logs truncated at ${maxChars} chars]`);
      break;
    }
    out.push(clean);
    used += clean.length;
  }
  return out;
}

function describeShape(value: unknown): string {
  if (Array.isArray(value)) {
    const sampleKeys =
      value.length > 0 && typeof value[0] === "object" && value[0] !== null
        ? `{ ${Object.keys(value[0] as Record<string, unknown>).slice(0, 8).join(", ")} }`
        : typeof value[0];
    return `Array(${value.length}) of ${sampleKeys}`;
  }
  if (typeof value === "object" && value !== null) {
    const keys = Object.keys(value as Record<string, unknown>);
    return `Object(${keys.length} keys: ${keys.slice(0, 12).join(", ")}${keys.length > 12 ? ", …" : ""})`;
  }
  return typeof value;
}

export function safeJsonStringify(value: unknown): string {
  const seen = new WeakSet<object>();
  return JSON.stringify(value, (_key, val: unknown) => {
    if (typeof val === "bigint") return val.toString();
    if (typeof val === "object" && val !== null) {
      if (seen.has(val)) return "[Circular]";
      seen.add(val);
    }
    return val;
  }) ?? "null";
}

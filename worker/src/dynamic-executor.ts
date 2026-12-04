import {
  GUEST_RUNTIME_PRELUDE,
  normalizeError,
  type ExecuteResult,
  type Executor,
  type HostFunction,
} from "@xbox-codemode/core";

export interface WorkerLoaderBinding {
  load(spec: {
    compatibilityDate: string;
    mainModule: string;
    modules: Record<string, string>;
    globalOutbound: null;
    env?: Record<string, unknown>;
  }): {
    getEntrypoint(): {
      fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
    };
  };
}

/**
 * Cloudflare Dynamic Workers executor (Workers Paid plan, `worker_loaders` binding).
 * Runs guest JS inside an ephemeral V8 isolate with `globalOutbound: null` (zero direct internet access)
 * and routes all host operations through a scoped RPC handler in the parent Worker.
 */
const MAX_DYNAMIC_HOST_CALLS = 64;
const MAX_DYNAMIC_IPC_BYTES = 4 * 1024 * 1024;
const MAX_DYNAMIC_CONCURRENT_RPC = 4;

export class DynamicWorkerExecutor implements Executor {
  constructor(private readonly loader: WorkerLoaderBinding) {}

  async execute(
    code: string,
    hostFns: Record<string, HostFunction>,
    options: { timeoutMs?: number; memoryLimitBytes?: number; readOnly?: boolean } = {},
  ): Promise<ExecuteResult> {
    const start = Date.now();
    const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 15_000, 250), 30_000);
    const logs: string[] = [];
    let rpcCount = 0;
    let activeRpc = 0;
    let aborted = false;

    const trimmed = code.trim();
    const looksLikeFnExpr =
      /^(async\s*)?(\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/.test(trimmed) ||
      /^(async\s+)?function\b/.test(trimmed);
    const userInvocation = looksLikeFnExpr
      ? `const __fn = (${trimmed}); return await __fn();`
      : trimmed;

    const moduleSource = `
export default {
  async fetch(request, env) {
    const logs = [];
    const console = {
      log: (...a) => logs.length < 100 && logs.push(a.map(x => typeof x === "string" ? x : JSON.stringify(x)).join(" ")),
      warn: (...a) => logs.length < 100 && logs.push("[warn] " + a.map(x => typeof x === "string" ? x : JSON.stringify(x)).join(" ")),
      error: (...a) => logs.length < 100 && logs.push("[error] " + a.map(x => typeof x === "string" ? x : JSON.stringify(x)).join(" ")),
    };
    async function __host(name, ...args) {
      const res = await env.HOST_RPC.fetch("https://host.internal/rpc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, args }),
      });
      const payload = await res.json();
      if (!res.ok || payload.error) {
        const err = new Error(payload.error?.message || "Host RPC error");
        err.__xboxEnvelope = payload.error;
        throw err;
      }
      return payload.result;
    }
    try {
      ${GUEST_RUNTIME_PRELUDE}
      const value = await (async () => {
        ${userInvocation}
      })();
      return Response.json({ ok: true, value: value === undefined ? null : value, logs });
    } catch (err) {
      const envelope = err && err.__xboxEnvelope
        ? err.__xboxEnvelope
        : { source: "sandbox", code: (err && err.name) || "GUEST_ERROR", message: (err && err.message) ? String(err.message) : String(err) };
      return Response.json({ ok: false, error: envelope, logs }, { status: 200 });
    }
  }
};
`;

    // Host-side loopback fetcher passed as env.HOST_RPC to the isolated worker
    const hostRpcFetcher = {
      fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        void input;
        if (aborted) {
          return Response.json(
            { error: { source: "sandbox", code: "EXECUTION_TIMEOUT", message: "Execution already timed out." } },
            { status: 408 },
          );
        }
        if (++rpcCount > MAX_DYNAMIC_HOST_CALLS) {
          return Response.json(
            { error: { source: "sandbox", code: "HOST_CALL_LIMIT", message: `Exceeded maximum of ${MAX_DYNAMIC_HOST_CALLS} host calls.` } },
            { status: 429 },
          );
        }
        if (activeRpc >= MAX_DYNAMIC_CONCURRENT_RPC) {
          return Response.json(
            { error: { source: "sandbox", code: "CONCURRENCY_LIMIT", message: `Exceeded maximum of ${MAX_DYNAMIC_CONCURRENT_RPC} concurrent host calls.` } },
            { status: 429 },
          );
        }
        const rawBody = String(init?.body ?? "{}");
        if (rawBody.length > MAX_DYNAMIC_IPC_BYTES) {
          return Response.json(
            { error: { source: "sandbox", code: "IPC_PAYLOAD_TOO_LARGE", message: "Host RPC payload exceeded byte limit." } },
            { status: 413 },
          );
        }
        activeRpc++;
        try {
          const body = JSON.parse(rawBody) as { name?: string; args?: unknown[] };
          const fnName = String(body.name ?? "");
          const target = Object.prototype.hasOwnProperty.call(hostFns, fnName)
            ? hostFns[fnName]
            : undefined;
          if (!target) {
            return Response.json(
              { error: { source: "sandbox", code: "UNKNOWN_HOST_FN", message: `Unknown host function "${fnName}".` } },
              { status: 400 },
            );
          }
          const result = await target(...(Array.isArray(body.args) ? body.args : []));
          const serialized = JSON.stringify({ result: result ?? null });
          if (serialized.length > MAX_DYNAMIC_IPC_BYTES) {
            return Response.json(
              { error: { source: "sandbox", code: "IPC_RESPONSE_TOO_LARGE", message: "Host RPC response exceeded byte limit." } },
              { status: 413 },
            );
          }
          return new Response(serialized, { headers: { "Content-Type": "application/json" } });
        } catch (err) {
          return Response.json({ error: normalizeError(err, "sandbox") }, { status: 400 });
        } finally {
          activeRpc = Math.max(0, activeRpc - 1);
        }
      },
    };

    try {
      const worker = this.loader.load({
        compatibilityDate: "2025-04-01",
        mainModule: "guest.mjs",
        modules: { "guest.mjs": moduleSource },
        globalOutbound: null,
        env: { HOST_RPC: hostRpcFetcher },
      });

      const controller = new AbortController();
      const timer = setTimeout(() => {
        aborted = true;
        controller.abort();
      }, timeoutMs);
      try {
        const res = await worker.getEntrypoint().fetch("https://guest.internal/run", {
          method: "POST",
          signal: controller.signal,
        });
        const data = (await res.json()) as {
          ok: boolean;
          value?: unknown;
          error?: unknown;
          logs?: string[];
        };
        if (Array.isArray(data.logs)) logs.push(...data.logs);
        if (!data.ok) {
          return {
            logs,
            durationMs: Date.now() - start,
            error: normalizeError(data.error, "sandbox"),
          };
        }
        return { value: data.value, logs, durationMs: Date.now() - start };
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      return {
        logs,
        durationMs: Date.now() - start,
        error: normalizeError(err, "sandbox"),
      };
    }
  }
}

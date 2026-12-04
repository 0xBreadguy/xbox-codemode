import {
  getQuickJS,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSWASMModule,
} from "quickjs-emscripten";
import {
  GUEST_RUNTIME_PRELUDE,
  normalizeError,
  safeJsonStringify,
  type ExecuteResult,
  type Executor,
  type HostFunction,
  type XboxErrorEnvelope,
} from "@xbox-codemode/core";

let quickJsModulePromise: Promise<QuickJSWASMModule> | null = null;

function loadQuickJs(): Promise<QuickJSWASMModule> {
  if (!quickJsModulePromise) {
    quickJsModulePromise = getQuickJS();
  }
  return quickJsModulePromise;
}

const MAX_LOG_LINES = 100;
const MAX_HOST_CALLS = 64;
const MAX_CONCURRENT_HOST_CALLS = 4;
const MAX_IPC_BYTES = 8 * 1024 * 1024;

export class QuickJsExecutor implements Executor {
  async execute(
    code: string,
    hostFns: Record<string, HostFunction>,
    options: { timeoutMs?: number; memoryLimitBytes?: number; readOnly?: boolean } = {},
  ): Promise<ExecuteResult> {
    const start = Date.now();
    const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 5_000, 100), 30_000);
    const memoryLimitBytes = options.memoryLimitBytes ?? 32 * 1024 * 1024;
    const deadline = start + timeoutMs;

    const QuickJS = await loadQuickJs();
    const runtime = QuickJS.newRuntime();
    runtime.setMemoryLimit(memoryLimitBytes);
    runtime.setMaxStackSize(512 * 1024);

    let timedOut = false;
    runtime.setInterruptHandler(() => {
      if (Date.now() > deadline) {
        timedOut = true;
        return true;
      }
      return false;
    });

    const vm = runtime.newContext();
    const logs: string[] = [];
    const trackedHandles: QuickJSHandle[] = [];
    let settled = false;
    let hostCallCount = 0;
    let activeHostCalls = 0;
    const hostWaiters: Array<() => void> = [];
    const acquireHostSlot = async (): Promise<boolean> => {
      while (activeHostCalls >= MAX_CONCURRENT_HOST_CALLS) {
        if (settled || timedOut) return false;
        await new Promise<void>((r) => hostWaiters.push(r));
      }
      if (settled || timedOut) return false;
      activeHostCalls++;
      return true;
    };
    const releaseHostSlot = () => {
      activeHostCalls = Math.max(0, activeHostCalls - 1);
      const next = hostWaiters.shift();
      if (next) next();
    };

    let resolveOuter!: (value: ExecuteResult) => void;
    const outerPromise = new Promise<ExecuteResult>((res) => {
      resolveOuter = res;
    });

    const finish = (result: ExecuteResult) => {
      if (settled) return;
      settled = true;
      while (hostWaiters.length > 0) hostWaiters.shift()?.();
      resolveOuter(result);
    };

    const wallTimer = setTimeout(() => {
      timedOut = true;
      finish({
        logs,
        durationMs: Date.now() - start,
        error: {
          source: "sandbox",
          code: "EXECUTION_TIMEOUT",
          message: `Guest script exceeded ${timeoutMs}ms wall-clock timeout.`,
          hint: "Narrow your query, reduce loop iterations, or pass a higher timeoutMs.",
        },
      });
    }, timeoutMs + 25);

    const drainJobs = () => {
      if (settled) return;
      while (runtime.hasPendingJob()) {
        const jobResult = runtime.executePendingJobs(16);
        if (jobResult.error) {
          const errVal = vm.dump(jobResult.error);
          jobResult.error.dispose();
          finish({
            logs,
            durationMs: Date.now() - start,
            error: extractGuestError(errVal, timedOut, timeoutMs),
          });
          return;
        }
        if (timedOut || Date.now() > deadline) {
          timedOut = true;
          finish({
            logs,
            durationMs: Date.now() - start,
            error: {
              source: "sandbox",
              code: "EXECUTION_TIMEOUT",
              message: `Guest script exceeded ${timeoutMs}ms execution timeout.`,
            },
          });
          return;
        }
      }
    };

    try {
      // 1. Inject console capture (never writes to stdout!)
      const logFn = vm.newFunction("__log", (levelHandle, msgHandle) => {
        if (logs.length >= MAX_LOG_LINES) return;
        const level = vm.getString(levelHandle);
        const msg = vm.getString(msgHandle).slice(0, 1000);
        logs.push(level === "log" ? msg : `[${level}] ${msg}`);
      });
      trackedHandles.push(logFn);
      vm.setProp(vm.global, "__log", logFn);

      // 2. Inject host RPC dispatcher (__hostJson(name, argsJson) -> Promise<resultJson>)
      const hostBridgeFn = vm.newFunction("__hostJson", (nameHandle, argsJsonHandle) => {
        const fnName = vm.getString(nameHandle);
        const argsJson = vm.getString(argsJsonHandle);
        const deferred = vm.newPromise();

        if (++hostCallCount > MAX_HOST_CALLS) {
          const errJson = JSON.stringify({
            source: "sandbox",
            code: "HOST_CALL_LIMIT",
            message: `Exceeded maximum of ${MAX_HOST_CALLS} host calls in a single script.`,
          });
          const h = vm.newString(errJson);
          deferred.reject(h);
          h.dispose();
          deferred.settled.then(drainJobs);
          return deferred.handle;
        }

        if (argsJson.length > MAX_IPC_BYTES) {
          const errJson = JSON.stringify({
            source: "sandbox",
            code: "IPC_PAYLOAD_TOO_LARGE",
            message: "Host call arguments exceeded IPC byte limit.",
          });
          const h = vm.newString(errJson);
          deferred.reject(h);
          h.dispose();
          deferred.settled.then(drainJobs);
          return deferred.handle;
        }

        const targetFn = Object.prototype.hasOwnProperty.call(hostFns, fnName)
          ? hostFns[fnName]
          : undefined;

        if (!targetFn) {
          const errJson = JSON.stringify({
            source: "sandbox",
            code: "UNKNOWN_HOST_FN",
            message: `Unknown host function "${fnName}".`,
          });
          const h = vm.newString(errJson);
          deferred.reject(h);
          h.dispose();
          deferred.settled.then(drainJobs);
          return deferred.handle;
        }

        let parsedArgs: unknown[];
        try {
          const raw = JSON.parse(argsJson);
          parsedArgs = Array.isArray(raw) ? raw : [];
        } catch {
          parsedArgs = [];
        }

        Promise.resolve()
          .then(async () => {
            const acquired = await acquireHostSlot();
            if (!acquired || settled || timedOut) {
              throw { source: "sandbox", code: "EXECUTION_TIMEOUT", message: "Host call cancelled after timeout." };
            }
            try {
              return await targetFn(...parsedArgs);
            } finally {
              releaseHostSlot();
            }
          })
          .then(
            (resVal) => {
              if (settled) return;
              const serialized = safeJsonStringify(resVal ?? null);
              if (serialized.length > MAX_IPC_BYTES) {
                const errHandle = vm.newString(
                  JSON.stringify({
                    source: "sandbox",
                    code: "IPC_RESPONSE_TOO_LARGE",
                    message: "Host response exceeded IPC byte limit.",
                  }),
                );
                deferred.reject(errHandle);
                errHandle.dispose();
              } else {
                const resHandle = vm.newString(serialized);
                deferred.resolve(resHandle);
                resHandle.dispose();
              }
              drainJobs();
            },
            (err) => {
              if (settled) return;
              const envErr = normalizeError(err, "sandbox");
              const errHandle = vm.newString(JSON.stringify(envErr));
              deferred.reject(errHandle);
              errHandle.dispose();
              drainJobs();
            },
          );

        return deferred.handle;
      });
      trackedHandles.push(hostBridgeFn);
      vm.setProp(vm.global, "__hostJson", hostBridgeFn);

      // 3. Inject completion callbacks
      const doneFn = vm.newFunction("__done", (resultJsonHandle) => {
        const jsonStr = vm.getString(resultJsonHandle);
        let value: unknown = null;
        try {
          value = jsonStr ? JSON.parse(jsonStr) : null;
        } catch {
          value = jsonStr;
        }
        finish({ value, logs, durationMs: Date.now() - start });
      });
      trackedHandles.push(doneFn);
      vm.setProp(vm.global, "__done", doneFn);

      const failFn = vm.newFunction("__fail", (errJsonHandle) => {
        const raw = vm.getString(errJsonHandle);
        let parsed: unknown = raw;
        try {
          parsed = JSON.parse(raw);
        } catch {
          // keep string
        }
        finish({
          logs,
          durationMs: Date.now() - start,
          error: extractGuestError(parsed, timedOut, timeoutMs),
        });
      });
      trackedHandles.push(failFn);
      vm.setProp(vm.global, "__fail", failFn);

      // 4. Build wrapped guest script
      const wrappedScript = buildGuestWrapper(code);
      const evalRes = vm.evalCode(wrappedScript, "xbox-codemode-guest.js");

      if (evalRes.error) {
        const dumped = vm.dump(evalRes.error);
        evalRes.error.dispose();
        finish({
          logs,
          durationMs: Date.now() - start,
          error: extractGuestError(dumped, timedOut, timeoutMs),
        });
      } else {
        evalRes.value.dispose();
        drainJobs();
      }

      return await outerPromise;
    } catch (err) {
      return {
        logs,
        durationMs: Date.now() - start,
        error: extractGuestError(err, timedOut, timeoutMs),
      };
    } finally {
      clearTimeout(wallTimer);
      for (const h of trackedHandles) {
        try {
          h.dispose();
        } catch {
          // ignore
        }
      }
      try {
        vm.dispose();
      } catch {
        // ignore
      }
      try {
        runtime.dispose();
      } catch {
        // ignore
      }
    }
  }
}

function buildGuestWrapper(rawCode: string): string {
  const trimmed = rawCode.trim();
  // Detect whether user passed an async arrow/function expression or raw statements
  const looksLikeFnExpr =
    /^(async\s*)?(\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/.test(trimmed) ||
    /^(async\s+)?function\b/.test(trimmed);

  const userInvocation = looksLikeFnExpr
    ? `const __fn = (${trimmed}); return await __fn();`
    : trimmed;

  return `
"use strict";
const console = {
  log: (...a) => __log("log", a.map(x => typeof x === "string" ? x : JSON.stringify(x)).join(" ")),
  warn: (...a) => __log("warn", a.map(x => typeof x === "string" ? x : JSON.stringify(x)).join(" ")),
  error: (...a) => __log("error", a.map(x => typeof x === "string" ? x : JSON.stringify(x)).join(" ")),
};
async function __host(name, ...args) {
  let raw;
  try {
    raw = await __hostJson(name, JSON.stringify(args));
  } catch (e) {
    let parsed;
    try { parsed = JSON.parse(String(e)); } catch { parsed = { source: "sandbox", code: "HOST_ERROR", message: String(e) }; }
    const err = new Error(parsed.message || "Host call failed");
    err.__xboxEnvelope = parsed;
    throw err;
  }
  return raw ? JSON.parse(raw) : null;
}

(async () => {
  try {
    ${GUEST_RUNTIME_PRELUDE}
    const __result = await (async () => {
      ${userInvocation}
    })();
    __done(JSON.stringify(__result === undefined ? null : __result));
  } catch (err) {
    if (err && err.__xboxEnvelope) {
      __fail(JSON.stringify(err.__xboxEnvelope));
    } else {
      __fail(JSON.stringify({
        source: "sandbox",
        code: (err && err.name) || "GUEST_ERROR",
        message: (err && err.message) ? String(err.message) : String(err),
      }));
    }
  }
})();
`;
}

function extractGuestError(raw: unknown, timedOut: boolean, timeoutMs: number): XboxErrorEnvelope {
  if (timedOut) {
    return {
      source: "sandbox",
      code: "EXECUTION_TIMEOUT",
      message: `Guest script exceeded ${timeoutMs}ms execution timeout.`,
    };
  }
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if ("source" in obj && "code" in obj && "message" in obj) {
      return normalizeError(obj, "sandbox");
    }
    const name = typeof obj.name === "string" ? obj.name : "SANDBOX_ERROR";
    const msg = typeof obj.message === "string" ? obj.message : safeJsonStringify(raw);
    if (/out of memory|allocation/i.test(msg)) {
      return {
        source: "sandbox",
        code: "OUT_OF_MEMORY",
        message: "Guest script exceeded sandbox memory limit.",
        hint: "Filter/project fewer objects inside your script instead of allocating giant arrays.",
      };
    }
    if (/interrupted/i.test(msg)) {
      return {
        source: "sandbox",
        code: "EXECUTION_TIMEOUT",
        message: `Guest script was interrupted after ${timeoutMs}ms.`,
      };
    }
    return { source: "sandbox", code: name, message: msg };
  }
  const str = String(raw ?? "Unknown sandbox error");
  if (/out of memory/i.test(str)) {
    return { source: "sandbox", code: "OUT_OF_MEMORY", message: "Guest script exceeded sandbox memory limit." };
  }
  if (/interrupted/i.test(str)) {
    return { source: "sandbox", code: "EXECUTION_TIMEOUT", message: `Guest script exceeded ${timeoutMs}ms timeout.` };
  }
  return normalizeError(str, "sandbox");
}

export type { QuickJSContext };

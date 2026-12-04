import { describe, expect, it } from "vitest";
import { QuickJsExecutor } from "@xbox-codemode/sandbox-quickjs";

describe("QuickJS WASM sandbox security & isolation", () => {
  const executor = new QuickJsExecutor();

  const minimalBindings = {
    __getEnv: () => ({ mode: "local" }),
    __find: (q: unknown) => [{ id: `hit:${String(q)}` }],
    __echo: async (v: unknown) => ({ echoed: v }),
  };

  it("executes both arrow functions and raw bodies and captures console logs", async () => {
    const r1 = await executor.execute(
      `async () => { console.log("hi"); return await __host("__echo", { ok: 42 }); }`,
      minimalBindings,
    );
    expect(r1.error).toBeUndefined();
    expect(r1.value).toEqual({ echoed: { ok: 42 } });
    expect(r1.logs).toEqual(["hi"]);

    const r2 = await executor.execute(`const h = await find("test"); return h[0].id;`, minimalBindings);
    expect(r2.error).toBeUndefined();
    expect(r2.value).toBe("hit:test");
  });

  it("enforces zero Node/fetch globals and prevents cross-call prototype pollution", async () => {
    const r1 = await executor.execute(
      `async () => {
        Object.prototype.polluted = "yes";
        return {
          hasProcess: typeof process !== "undefined",
          hasRequire: typeof require !== "undefined",
          hasFetch: typeof fetch !== "undefined",
          hasGlobal: typeof global !== "undefined",
        };
      }`,
      minimalBindings,
    );
    expect(r1.error).toBeUndefined();
    expect(r1.value).toEqual({
      hasProcess: false,
      hasRequire: false,
      hasFetch: false,
      hasGlobal: false,
    });

    const r2 = await executor.execute(`async () => ({ leaked: ({}).polluted ?? null })`, minimalBindings);
    expect(r2.error).toBeUndefined();
    expect(r2.value).toEqual({ leaked: null });
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("interrupts infinite loops cleanly within timeout without wedging subsequent runs", async () => {
    const bad = await executor.execute(`async () => { while (true) {} }`, minimalBindings, {
      timeoutMs: 250,
    });
    expect(bad.error?.code).toBe("EXECUTION_TIMEOUT");

    const after = await executor.execute(`async () => 123`, minimalBindings);
    expect(after.error).toBeUndefined();
    expect(after.value).toBe(123);
  });

  it("enforces memory limits on allocation bombs", async () => {
    const res = await executor.execute(
      `async () => {
        const arr = [];
        let s = "x".repeat(1024);
        for (let i = 0; i < 40; i++) {
          s = s + s;
          arr.push(s);
        }
        return arr.length;
      }`,
      minimalBindings,
      { memoryLimitBytes: 8 * 1024 * 1024, timeoutMs: 2_000 },
    );
    expect(res.error).toBeDefined();
    expect(["OUT_OF_MEMORY", "EXECUTION_TIMEOUT", "InternalError"]).toContain(res.error?.code);
  });
});

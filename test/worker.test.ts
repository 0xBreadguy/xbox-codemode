import { describe, expect, it } from "vitest";
import { createWorkerHandler, type WorkerEnv } from "../worker/src/index.js";

function mcpRequest(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("https://xbox-mcp.example.workers.dev/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

describe("BYO Cloudflare Worker (Lite Mode & Auth Guard)", () => {
  it("serves metadata at / and health at /health", async () => {
    const worker = createWorkerHandler();
    const res = await worker.fetch(new Request("https://xbox-mcp.example.workers.dev/"), {});
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.name).toBe("xbox-codemode");
    expect(json.mode).toBe("worker-lite");

    const health = await worker.fetch(new Request("https://xbox-mcp.example.workers.dev/health"), {});
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, mode: "worker-lite" });
  });

  it("fails closed (503) if PlayFab secrets OR write mode are configured without XBOX_CODEMODE_BEARER_TOKEN", async () => {
    const worker = createWorkerHandler();
    const res = await worker.fetch(
      mcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      { PLAYFAB_TITLE_ID: "AB12C", PLAYFAB_SECRET_KEY: "secret-should-not-be-public" },
    );
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("MISCONFIGURED_AUTH");

    const writeUnauth = await worker.fetch(
      mcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      { XBOX_CODEMODE_ALLOW_WRITES: "1" },
    );
    expect(writeUnauth.status).toBe(503);
    expect(((await writeUnauth.json()) as { error: string }).error).toBe("MISCONFIGURED_AUTH");

    // Reject oversized HTTP payload (>256 KB) before MCP/Zod parsing
    const hugeBody = "x".repeat(300 * 1024);
    const tooLarge = await worker.fetch(
      new Request("https://xbox-mcp.example.workers.dev/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: hugeBody,
      }),
      {},
    );
    expect(tooLarge.status).toBe(413);
  });

  it("enforces Bearer auth when XBOX_MCP_BEARER_TOKEN is set and serves Streamable HTTP MCP", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/Admin/GetTitleData")) {
        return new Response(JSON.stringify({ code: 200, data: { Data: { Season: "4" } } }), { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const worker = createWorkerHandler(mockFetch);
    const env: WorkerEnv = {
      XBOX_CODEMODE_BEARER_TOKEN: "top-secret-bearer-token",
      PLAYFAB_TITLE_ID: "AB12C",
      PLAYFAB_SECRET_KEY: "pf-secret",
      XBOX_CODEMODE_OFFLINE_DOCS_ONLY: "1",
    };

    // Unauthenticated rejected with 401
    const unauth = await worker.fetch(
      mcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      env,
    );
    expect(unauth.status).toBe(401);

    const authHeaders = { Authorization: "Bearer top-secret-bearer-token" };

    // tools/list returns Lite Mode structured tools on Free plan (no env.LOADER)
    const listRes = await worker.fetch(
      mcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, authHeaders),
      env,
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    expect(listJson.result.tools.map((t) => t.name)).toEqual(["search_xbox", "describe_xbox", "execute_playfab"]);

    // search_xbox works over bundled catalog
    const searchRes = await worker.fetch(
      mcpRequest(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "search_xbox", arguments: { query: "GetTitleData", scope: ["playfab"], limit: 3 } },
        },
        authHeaders,
      ),
      env,
    );
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as { result: { content: Array<{ text: string }> } };
    expect(searchJson.result.content[0]?.text).toContain("Admin.GetTitleData");

    // execute_playfab hits mocked PlayFab endpoint through host broker
    const execRes = await worker.fetch(
      mcpRequest(
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "execute_playfab", arguments: { path: "/Admin/GetTitleData", body: { Keys: ["Season"] } } },
        },
        authHeaders,
      ),
      env,
    );
    expect(execRes.status).toBe(200);
    const execJson = (await execRes.json()) as { result: { content: Array<{ text: string }> } };
    expect(execJson.result.content[0]?.text).toContain('"Season":"4"');
  });
});

import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";

const CLI_ENTRY = resolve(process.cwd(), "packages/cli/dist/cli.js");

describe("Local MCP stdio E2E (dist/cli.js)", () => {
  it("exposes strictly 2 compact Code Mode tools and executes search + spill-over results cleanly", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI_ENTRY],
      env: {
        ...process.env,
        XBOX_CODEMODE_OFFLINE_DOCS_ONLY: "1",
        XBOX_CODEMODE_MAX_TOKENS: "500",
      },
    });

    const client = new Client({ name: "xbox-mcp-test-client", version: "0.1.0" });
    await client.connect(transport);

    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(["search", "execute"]);

      // Verify compact token budget (~1,200 tokens max for all tool schemas combined)
      const totalChars = JSON.stringify(tools).length;
      const approxTokens = Math.ceil(totalChars / 4);
      expect(approxTokens).toBeLessThan(1800);

      // Run a real Code Mode `search` query
      const searchRes = await client.callTool({
        name: "search",
        arguments: {
          code: `async () => {
            const hits = await find("GetTitleData", { in: ["playfab"], limit: 3 });
            const hr = await gdk.hresult("0x8015DC12");
            return { hitIds: hits.map(h => h.id), hresult: hr.name, mode: env.mode };
          }`,
        },
      });
      expect(searchRes.isError).toBeFalsy();
      const parsed = JSON.parse((searchRes.content as Array<{ text: string }>)[0]!.text);
      expect(parsed.mode).toBe("local");
      expect(parsed.hitIds).toContain("Admin.GetTitleData");
      expect(parsed.hresult).toBe("XO_E_NO_ACCESS_TO_SANDBOX");

      // Verify `search` blocks authenticated execute-only APIs
      const blocked = await client.callTool({
        name: "search",
        arguments: {
          code: `async () => await playfab.request("/Admin/GetTitleData", {})`,
        },
      });
      expect(blocked.isError).toBe(true);
      expect((blocked.content as Array<{ text: string }>)[0]!.text).toContain("READONLY_SEARCH_TOOL");

      // Verify truncation spill-over and retrieval via `results.get(id)` in `execute`
      const big = await client.callTool({
        name: "execute",
        arguments: {
          code: `async () => Array.from({ length: 200 }, (_, i) => ({ idx: i, text: "item-" + i + "-payload" }))`,
        },
      });
      expect(big.isError).toBeFalsy();
      const bigPayload = JSON.parse((big.content as Array<{ text: string }>)[0]!.text);
      expect(bigPayload.truncated).toBe(true);
      expect(typeof bigPayload.resultId).toBe("string");

      const retrieved = await client.callTool({
        name: "execute",
        arguments: {
          code: `async () => {
            const full = await results.get(${JSON.stringify(bigPayload.resultId)});
            return { count: full.length, last: full[full.length - 1].idx };
          }`,
        },
      });
      expect(retrieved.isError).toBeFalsy();
      expect(JSON.parse((retrieved.content as Array<{ text: string }>)[0]!.text)).toEqual({
        count: 200,
        last: 199,
      });
    } finally {
      await client.close();
    }
  });
});

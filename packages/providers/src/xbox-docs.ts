import type { DocsProvider, EnvSummary, ToolHit, XboxCatalog, XboxErrorEnvelope } from "@xbox-codemode/core";

const DOCS_ORIGIN = "https://docs.xbox.com";
const DOCS_MCP_URL = `${DOCS_ORIGIN}/mcp`;

export interface XboxDocsProviderOptions {
  catalog: XboxCatalog;
  liveProxy?: boolean;
  fetchImpl?: typeof fetch;
}

export class XboxDocsProvider implements DocsProvider {
  private readonly fetchFn: typeof fetch;
  private readonly liveProxy: boolean;

  constructor(private readonly opts: XboxDocsProviderOptions) {
    this.fetchFn = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.liveProxy = opts.liveProxy ?? true;
  }

  getStatus(): EnvSummary["docs"] {
    return {
      available: true,
      indexedPages: this.opts.catalog.index.docs.length,
      liveProxy: this.liveProxy,
    };
  }

  async search(query: string, opts: { limit?: number; live?: boolean } = {}): Promise<ToolHit[]> {
    const limit = Math.min(Math.max(opts.limit ?? 10, 1), 30);
    const localHits: ToolHit[] = this.opts.catalog.searchDocs(query, { limit }).map((d) => ({
      id: `doc:${d.path}`,
      kind: "doc",
      title: d.title,
      summary: d.summary,
      call: `await docs.read(${JSON.stringify(d.path)})`,
      meta: { section: d.section, url: `${DOCS_ORIGIN}${d.path}`, source: "bundled-llms-txt" },
    }));

    if (!opts.live || !this.liveProxy) {
      return localHits;
    }

    try {
      const liveText = await this.callDocsMcpTool("search_xbox_game_development", { query });
      if (liveText) {
        localHits.unshift({
          id: `doc-live:${query}`,
          kind: "doc",
          title: `Live docs.xbox.com search: ${query}`,
          summary: liveText.slice(0, 1600),
          meta: { source: "docs.xbox.com/mcp" },
        });
      }
    } catch {
      // Graceful fallback to bundled llms.txt index if upstream docs.xbox.com/mcp is unreachable.
    }

    return localHits.slice(0, limit);
  }

  async read(
    path: string,
    opts: { maxChars?: number } = {},
  ): Promise<{ path: string; url: string; content: string; truncated: boolean }> {
    const normalized = normalizeDocPath(path);
    const maxChars = Math.min(Math.max(opts.maxChars ?? 16_000, 500), 60_000);
    const mdUrl = `${DOCS_ORIGIN}${normalized}.md`;

    if (!this.liveProxy) {
      throw makeDocsError("LIVE_DOCS_DISABLED", "Live docs.xbox.com fetching is disabled in this environment.");
    }

    const res = await this.fetchFn(mdUrl, {
      headers: { Accept: "text/markdown, text/plain", "User-Agent": "xbox-codemode/0.1.0" },
      redirect: "follow",
    });

    if (!res.ok) {
      throw makeDocsError(
        `HTTP_${res.status}`,
        `Failed to fetch Xbox doc "${normalized}" (${mdUrl}): HTTP ${res.status}.`,
        "Verify the path using docs.search(query) first.",
        res.status,
      );
    }

    // Ensure any redirect stayed on docs.xbox.com
    if (res.url && !res.url.startsWith(DOCS_ORIGIN)) {
      throw makeDocsError("UNTRUSTED_REDIRECT", `Refused redirect outside ${DOCS_ORIGIN}.`);
    }

    const text = await res.text();
    const truncated = text.length > maxChars;
    return {
      path: normalized,
      url: `${DOCS_ORIGIN}${normalized}`,
      content: truncated ? text.slice(0, maxChars) : text,
      truncated,
    };
  }

  async queryFs(command: string): Promise<{ output: string }> {
    if (!this.liveProxy) {
      throw makeDocsError("LIVE_DOCS_DISABLED", "Live docs.xbox.com/mcp proxy is disabled.");
    }
    const output = await this.callDocsMcpTool("query_docs_filesystem_xbox_game_development", { command });
    return { output };
  }

  private async callDocsMcpTool(name: string, args: Record<string, unknown>): Promise<string> {
    const res = await this.fetchFn(DOCS_MCP_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "User-Agent": "xbox-codemode/0.1.0",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    if (!res.ok) {
      throw makeDocsError(`HTTP_${res.status}`, `docs.xbox.com/mcp returned HTTP ${res.status}.`, undefined, res.status);
    }
    const body = await res.text();
    const dataLine = body
      .split(/\r?\n/)
      .find((line) => line.startsWith("data:"))
      ?.slice(5)
      .trim();
    const payload = JSON.parse(dataLine ?? body) as {
      result?: { content?: Array<{ type: string; text?: string }> };
      error?: { message?: string };
    };
    if (payload.error) {
      throw makeDocsError("DOCS_MCP_ERROR", payload.error.message ?? "docs.xbox.com/mcp error");
    }
    return (payload.result?.content ?? []).map((c) => c.text ?? "").join("\n");
  }
}

function normalizeDocPath(raw: string): string {
  let p = raw.trim();
  if (p.startsWith(DOCS_ORIGIN)) {
    p = p.slice(DOCS_ORIGIN.length);
  }
  if (/^https?:\/\//i.test(p)) {
    throw makeDocsError("INVALID_DOC_PATH", `Only ${DOCS_ORIGIN} paths are allowed.`);
  }
  p = p.split("#")[0]?.split("?")[0] ?? "";
  p = p.replace(/\.(md|mdx)$/i, "");
  if (!p.startsWith("/")) p = `/${p}`;
  if (p.includes("..") || /[^a-zA-Z0-9/_.-]/.test(p)) {
    throw makeDocsError("INVALID_DOC_PATH", `Invalid Xbox doc path "${raw}".`);
  }
  return p === "/" ? "/index" : p;
}

function makeDocsError(code: string, message: string, hint?: string, status?: number): XboxErrorEnvelope {
  return {
    source: "docs",
    code,
    message,
    ...(status !== undefined ? { status } : {}),
    ...(hint ? { hint } : {}),
  };
}

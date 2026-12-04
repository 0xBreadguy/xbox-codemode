import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { XboxCatalog } from "./catalog.js";
import { formatToolOutput, normalizeError, ResultSpillStore } from "./envelope.js";
import { lookupBuiltinHResult } from "./hresult.js";
import type { EnvSummary, Executor, HostFunction, ServerProviders } from "./types.js";

// Byte-identical descriptions across all machines/deployments so LLM prompt caches stay hot.
export const SEARCH_TOOL_DESCRIPTION = `Run read-only JavaScript (async arrow function or function body returning a value) against the Xbox & PlayFab catalog, docs, CLI reference, and local GDK environment. No credentials, no mutations.

Available globals:
- env: runtime availability ({ mode, allowWrites, confidentiality, playfab, cli, gdk, docs, catalog })
- find(query, opts?: { in?: ("playfab"|"cli"|"docs"|"samples"|"publishing")[], limit?: number }): Hit[]
- describe(id: string, depth?: number): string  // TS signature for PlayFab op ("Admin.GetTitleData"), "cli:<cmd>", "doc:<path>", or "sample:<name>"
- catalog.services(): { service, count, readCount, writeCount }[]
- catalog.searchPlayFab(q, opts?: { service?, effect?, entraOnly?, limit? }): PlayFabOp[]
- catalog.getOp(idOrPath): PlayFabOp | null
- catalog.resolveSchema(name, depth?: number): object | null
- catalog.searchCli(q, limit?): CliCommand[]
- catalog.searchSamples(q, opts?: { platform?: "pc"|"console", category?, limit? }): Sample[]
- docs.search(q, opts?: { limit?, live?: boolean }): Promise<Hit[]>
- docs.read(path, opts?: { maxChars?: number }): Promise<{ path, url, content, truncated }>
- gdk.editions() / gdk.resolve({ edition?, platform? })
- gdk.headers.find({ symbol, edition?, platform?: "pc"|"xbox", limit? })
- gdk.docs.search({ query, edition?, limit? }) / gdk.docs.read({ id, edition?, maxChars? })
- gdk.hresult(code: string | number): Promise<HResultInfo>
- gdk.samples.find({ query, platform?: "pc"|"console", limit? })
- gdk.gameConfig(opts?: { path?: string }): Promise<GameConfigReport>  // inspect & validate MicrosoftGame.config
- gdk.buildPlan({ solution, edition?, platform?, configuration?, vs? })

Example:
async () => {
  const hits = find("title data", { in: ["playfab"], limit: 5 });
  return { hits, sig: describe("Admin.GetTitleData") };
}`;

export const EXECUTE_TOOL_DESCRIPTION = `Execute JavaScript (async arrow function or function body returning a value) with authenticated Xbox/PlayFab/CLI/GDK capabilities. Superset of \`search\` globals, plus:

- playfab.request(path: string, body?: object, opts?: { titleId?: string, transport?: "auto"|"direct"|"cli" }): Promise<{ data, transport, titleId, path }>
- playfab.paginate(path: string, body?: object, opts?: { titleId?, tokenField?, itemsField?, maxPages?, maxItems? }): Promise<{ items, pagesFetched, more, continuationToken? }>
- playfab.<service>.<Op>(body?, opts?)  // e.g. playfab.admin.GetTitleData({ Keys: ["motd"] })
- xbox.status(): Promise<any>  // xbox auth status
- xbox.context(): Promise<any> // xbox context get
- xbox.describe(command?: string): Promise<string>  // xbox --skill or <cmd> --help
- xbox.call(argv: string[], opts?: { bodyFileJson?: object }): Promise<any>  // direct execFile with --no-input --output json-compact
- results.get(resultId: string): any  // retrieve spilled/truncated output from an earlier call for in-sandbox filtering

Security: Credentials are host-injected and never exposed to guest code. Read-only by default (set XBOX_CODEMODE_ALLOW_WRITES=1 for mutations). Offline GDK docs default to permissioned-type: public only.

Example:
async () => {
  const res = await playfab.request("/Admin/GetTitleData", { Keys: ["Season"] });
  return res.data;
}`;

const CODE_MODE_TOOLS: Tool[] = [
  {
    name: "search",
    description: SEARCH_TOOL_DESCRIPTION,
    inputSchema: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description: "JavaScript async arrow function or body to query catalogs, docs, and local GDK context.",
        },
        timeoutMs: {
          type: "number",
          description: "Optional execution timeout in milliseconds (default 5000, max 15000).",
        },
      },
      required: ["code"],
      additionalProperties: false,
    },
    annotations: {
      title: "Search Xbox, PlayFab & GDK",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "execute",
    description: EXECUTE_TOOL_DESCRIPTION,
    inputSchema: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description: "JavaScript async arrow function or body to run against PlayFab, Xbox CLI, docs, and GDK.",
        },
        timeoutMs: {
          type: "number",
          description: "Optional execution timeout in milliseconds (default 15000, max 30000).",
        },
      },
      required: ["code"],
      additionalProperties: false,
    },
    annotations: {
      title: "Execute Xbox & PlayFab Code Mode",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
];

const LITE_MODE_TOOLS: Tool[] = [
  {
    name: "search_xbox",
    description:
      "Search across 763 PlayFab REST operations, Xbox CLI commands, Xbox docs (717 pages), and GDK samples. Returns compact hits with paste-ready IDs.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query (e.g. 'title data', 'XUser', 'matchmaking')." },
        scope: {
          type: "array",
          items: { type: "string", enum: ["playfab", "cli", "docs", "samples", "publishing"] },
          description: "Optional domains to search (defaults to playfab, cli, docs, samples; use 'publishing' for certification/publishing guides).",
        },
        limit: { type: "number", description: "Maximum results (default 15, max 50)." },
        liveDocs: { type: "boolean", description: "When true, also query docs.xbox.com/mcp live search." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "describe_xbox",
    description:
      "Get exact TypeScript request/response signatures for a PlayFab op ('Admin.GetTitleData'), CLI command ('cli:sandbox'), full Xbox doc markdown ('doc:/build/...'), or decode an HRESULT ('hresult:0x8015DC12').",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Target ID from search_xbox, or 'hresult:0x8015DC12'." },
        depth: { type: "number", description: "Schema expansion depth (default 2, max 5)." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "execute_playfab",
    description:
      "Call a PlayFab REST endpoint through the authenticated host broker. Read-only by default unless XBOX_CODEMODE_ALLOW_WRITES=1 is set on the server.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "PlayFab API path (e.g. '/Admin/GetTitleData')." },
        body: { type: "object", description: "JSON request body matching the operation's request schema." },
        titleId: { type: "string", description: "Optional PlayFab TitleId override." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
];

export interface CreateXboxMcpServerOptions {
  providers: ServerProviders;
  executor?: Executor;
  catalog?: XboxCatalog;
  version?: string;
}

export function createXboxMcpServer(opts: CreateXboxMcpServerOptions): {
  server: Server;
  catalog: XboxCatalog;
  getEnvSummary: () => EnvSummary;
  spillStore: ResultSpillStore;
} {
  const catalog = opts.catalog ?? new XboxCatalog();
  const spillStore = new ResultSpillStore(24);
  const useCodeMode = Boolean(opts.executor) && opts.providers.mode !== "worker-lite";

  const getEnvSummary = (): EnvSummary => ({
    mode: opts.providers.mode,
    allowWrites: opts.providers.allowWrites,
    confidentiality: opts.providers.confidentiality,
    playfab: opts.providers.playfab.getStatus(),
    cli: opts.providers.cli?.getStatus() ?? {
      available: false,
      reason: "xbox CLI is only available in local stdio mode.",
    },
    gdk: opts.providers.gdk?.getStatus() ?? {
      available: false,
      reason: "Local GDK headers/docs are only available in local stdio mode on a machine with GDK configured.",
    },
    docs: opts.providers.docs.getStatus(),
    catalog: catalog.index.sources,
  });

  const server = new Server(
    {
      name: "xbox-codemode",
      version: opts.version ?? "0.1.0",
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: useCodeMode ? CODE_MODE_TOOLS : LITE_MODE_TOOLS,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;

    if (useCodeMode && opts.executor) {
      if (name !== "search" && name !== "execute") {
        return errorResponse(normalizeError({ source: "policy", code: "UNKNOWN_TOOL", message: `Unknown tool: ${name}` }));
      }
      const code = typeof args.code === "string" ? args.code : "";
      if (!code.trim()) {
        return errorResponse(normalizeError({ source: "sandbox", code: "EMPTY_CODE", message: "The `code` argument must be a non-empty JavaScript snippet." }));
      }
      const isSearchOnly = name === "search";
      const maxTimeout = isSearchOnly ? 15_000 : 30_000;
      const defaultTimeout = isSearchOnly ? 5_000 : 15_000;
      const requestedTimeout = typeof args.timeoutMs === "number" ? args.timeoutMs : defaultTimeout;
      const timeoutMs = Math.min(Math.max(requestedTimeout, 250), maxTimeout);

      const bindings = buildSandboxBindings({
        catalog,
        providers: opts.providers,
        getEnvSummary,
        spillStore,
        allowAuthenticated: !isSearchOnly,
      });

      const res = await opts.executor.execute(code, bindings, {
        timeoutMs,
        memoryLimitBytes: 32 * 1024 * 1024,
        readOnly: isSearchOnly,
      });

      if (res.error) {
        return errorResponse(normalizeError(res.error, "sandbox"), res.logs);
      }

      const text = formatToolOutput(res.value, {
        maxTokens: opts.providers.maxTokens ?? 6000,
        spillStore,
        logs: res.logs,
      });
      return { content: [{ type: "text", text }] };
    }

    // Lite Mode (Free-tier Cloudflare Worker fallback without Dynamic Worker Loader)
    try {
      if (name === "search_xbox") {
        const query = String(args.query ?? "");
        const scope = Array.isArray(args.scope)
          ? (args.scope as Array<"playfab" | "cli" | "docs" | "samples" | "publishing">)
          : undefined;
        const limit = typeof args.limit === "number" ? args.limit : 15;
        const hits = catalog.find(query, { in: scope, limit });
        if (args.liveDocs === true) {
          const liveHits = await opts.providers.docs.search(query, { limit: 6, live: true });
          const seen = new Set(hits.map((h) => h.id));
          for (const lh of liveHits) {
            if (!seen.has(lh.id)) hits.push(lh);
          }
        }
        return {
          content: [
            {
              type: "text",
              text: formatToolOutput({ env: getEnvSummary(), hits }, { maxTokens: opts.providers.maxTokens ?? 6000 }),
            },
          ],
        };
      }

      if (name === "describe_xbox") {
        const id = String(args.id ?? "").trim();
        const depth = Math.min(Math.max(typeof args.depth === "number" ? args.depth : 2, 1), 5);
        if (id.toLowerCase().startsWith("hresult:")) {
          const code = id.slice(8).trim();
          const info = opts.providers.gdk
            ? await opts.providers.gdk.hresult(code)
            : lookupBuiltinHResult(code);
          return { content: [{ type: "text", text: formatToolOutput(info) }] };
        }
        if (id.startsWith("doc:")) {
          const doc = await opts.providers.docs.read(id.slice(4));
          return { content: [{ type: "text", text: formatToolOutput(doc, { maxTokens: opts.providers.maxTokens ?? 6000 }) }] };
        }
        return { content: [{ type: "text", text: catalog.describe(id, depth) }] };
      }

      if (name === "execute_playfab") {
        const path = String(args.path ?? "");
        const body = (args.body && typeof args.body === "object" ? args.body : {}) as Record<string, unknown>;
        const titleId = typeof args.titleId === "string" ? args.titleId : undefined;
        const result = await opts.providers.playfab.request({ path, body, titleId });
        return {
          content: [
            {
              type: "text",
              text: formatToolOutput(result, { maxTokens: opts.providers.maxTokens ?? 6000 }),
            },
          ],
        };
      }

      return errorResponse(normalizeError({ source: "policy", code: "UNKNOWN_TOOL", message: `Unknown tool: ${name}` }));
    } catch (err) {
      return errorResponse(normalizeError(err, "playfab"));
    }
  });

  return { server, catalog, getEnvSummary, spillStore };
}

function errorResponse(envelope: ReturnType<typeof normalizeError>, logs?: string[]) {
  const payload = logs && logs.length > 0 ? { error: envelope, logs } : { error: envelope };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(payload) }],
  };
}

export function buildSandboxBindings(params: {
  catalog: XboxCatalog;
  providers: ServerProviders;
  getEnvSummary: () => EnvSummary;
  spillStore: ResultSpillStore;
  allowAuthenticated: boolean;
}): Record<string, HostFunction> {
  const { catalog, providers, getEnvSummary, spillStore, allowAuthenticated } = params;

  const missingGdk = (method: string) => () => {
    throw {
      source: "gdk",
      code: "GDK_NOT_AVAILABLE",
      message: `gdk.${method} is unavailable in ${providers.mode} mode.`,
      hint: "Run xbox-codemode locally via stdio on a machine with GDK (or XBOX_CODEMODE_GAMEDK_ROOT) configured.",
    };
  };

  const missingCli = (method: string) => () => {
    throw {
      source: "xbox-cli",
      code: "CLI_NOT_AVAILABLE",
      message: `xbox.${method} is unavailable in ${providers.mode} mode.`,
      hint: "Run xbox-codemode locally via stdio with the Xbox CLI (`xbox`) installed.",
    };
  };

  const authBlocked = (name: string) => () => {
    throw {
      source: "policy",
      code: "READONLY_SEARCH_TOOL",
      message: `${name} is not available inside the read-only \`search\` tool.`,
      hint: "Use the `execute` tool for authenticated PlayFab or Xbox CLI operations.",
    };
  };

  const bindings: Record<string, HostFunction> = {
    __getEnv: () => getEnvSummary(),
    __find: (q: unknown, opts?: unknown) =>
      catalog.find(String(q ?? ""), (opts ?? {}) as Parameters<XboxCatalog["find"]>[1]),
    __describe: (id: unknown, depth?: unknown) =>
      catalog.describe(String(id ?? ""), typeof depth === "number" ? depth : 2),
    __catalogServices: () => catalog.listPlayFabServices(),
    __catalogSearchPlayFab: (q: unknown, opts?: unknown) =>
      catalog.searchPlayFab(String(q ?? ""), (opts ?? {}) as Parameters<XboxCatalog["searchPlayFab"]>[1]),
    __catalogGetOp: (idOrPath: unknown) => catalog.getPlayFabOp(String(idOrPath ?? "")) ?? null,
    __catalogResolveSchema: (name: unknown, depth?: unknown) =>
      catalog.resolveSchema(String(name ?? ""), typeof depth === "number" ? depth : 3),
    __catalogSearchCli: (q: unknown, limit?: unknown) =>
      catalog.searchCli(String(q ?? ""), typeof limit === "number" ? limit : 15),
    __catalogSearchSamples: (q: unknown, opts?: unknown) =>
      catalog.searchSamples(String(q ?? ""), (opts ?? {}) as Parameters<XboxCatalog["searchSamples"]>[1]),

    __docsSearch: (q: unknown, opts?: unknown) =>
      providers.docs.search(String(q ?? ""), (opts ?? {}) as { limit?: number; live?: boolean }),
    __docsRead: (path: unknown, opts?: unknown) =>
      providers.docs.read(String(path ?? ""), (opts ?? {}) as { maxChars?: number }),
    __docsQueryFs: (command: unknown) => {
      if (!providers.docs.queryFs) {
        throw { source: "docs", code: "DOCS_FS_UNAVAILABLE", message: "Live docs filesystem proxy is disabled." };
      }
      return providers.docs.queryFs(String(command ?? ""));
    },

    __gdkEditions: () => (providers.gdk ? providers.gdk.editions() : missingGdk("editions")()),
    __gdkResolve: (opts?: unknown) =>
      providers.gdk ? providers.gdk.resolve((opts ?? {}) as { edition?: string; platform?: "pc" | "xbox" }) : missingGdk("resolve")(),
    __gdkFindHeaders: (opts: unknown) =>
      providers.gdk
        ? providers.gdk.findHeaders((opts ?? {}) as Parameters<NonNullable<ServerProviders["gdk"]>["findHeaders"]>[0])
        : missingGdk("headers.find")(),
    __gdkSearchDocs: (opts: unknown) =>
      providers.gdk
        ? providers.gdk.searchDocs((opts ?? {}) as Parameters<NonNullable<ServerProviders["gdk"]>["searchDocs"]>[0])
        : missingGdk("docs.search")(),
    __gdkReadDoc: (opts: unknown) =>
      providers.gdk
        ? providers.gdk.readDoc((opts ?? {}) as Parameters<NonNullable<ServerProviders["gdk"]>["readDoc"]>[0])
        : missingGdk("docs.read")(),
    __gdkHResult: (code: unknown) => {
      if (providers.gdk) return providers.gdk.hresult(code as string | number);
      const info = lookupBuiltinHResult(code as string | number);
      if (!info) {
        throw { source: "gdk", code: "INVALID_HRESULT", message: `Invalid HRESULT value: ${String(code)}` };
      }
      return info;
    },
    __gdkFindSamples: (opts: unknown) => {
      if (providers.gdk) {
        return providers.gdk.findSamples(
          (opts ?? {}) as Parameters<NonNullable<ServerProviders["gdk"]>["findSamples"]>[0],
        );
      }
      const o = (opts ?? {}) as { query?: string; platform?: "pc" | "console"; limit?: number };
      return catalog.searchSamples(String(o.query ?? ""), { platform: o.platform, limit: o.limit }).map((s) => ({
        ...s,
        githubUrl: `https://github.com/microsoft/Xbox-GDK-Samples/tree/main/${s.path}`,
      }));
    },
    __gdkGameConfig: (opts?: unknown) =>
      providers.gdk?.gameConfig
        ? providers.gdk.gameConfig((opts ?? {}) as { path?: string })
        : missingGdk("gameConfig")(),
    __gdkBuildPlan: (opts: unknown) =>
      providers.gdk
        ? providers.gdk.buildPlan((opts ?? {}) as Parameters<NonNullable<ServerProviders["gdk"]>["buildPlan"]>[0])
        : missingGdk("buildPlan")(),

    __resultsGet: (id: unknown) => spillStore.get(String(id ?? "")) ?? null,

    // Authenticated capabilities (blocked inside `search`)
    __playfabRequest: allowAuthenticated
      ? (path: unknown, body?: unknown, opts?: unknown) => {
          const o = (opts ?? {}) as { titleId?: string; transport?: "auto" | "direct" | "cli" };
          return providers.playfab.request({
            path: String(path ?? ""),
            body: (body && typeof body === "object" ? body : {}) as Record<string, unknown>,
            titleId: o.titleId,
            transport: o.transport,
          });
        }
      : authBlocked("playfab.request"),
    __playfabPaginate: allowAuthenticated
      ? (path: unknown, body?: unknown, opts?: unknown) => {
          const o = (opts ?? {}) as {
            titleId?: string;
            tokenField?: string;
            itemsField?: string;
            maxPages?: number;
            maxItems?: number;
          };
          return providers.playfab.paginate({
            path: String(path ?? ""),
            body: (body && typeof body === "object" ? body : {}) as Record<string, unknown>,
            ...o,
          });
        }
      : authBlocked("playfab.paginate"),

    __xboxStatus: allowAuthenticated
      ? () => (providers.cli ? providers.cli.status() : missingCli("status")())
      : authBlocked("xbox.status"),
    __xboxContext: allowAuthenticated
      ? () => (providers.cli ? providers.cli.context() : missingCli("context")())
      : authBlocked("xbox.context"),
    __xboxDescribe: allowAuthenticated
      ? (cmd?: unknown) => (providers.cli ? providers.cli.describe(cmd ? String(cmd) : undefined) : missingCli("describe")())
      : authBlocked("xbox.describe"),
    __xboxCall: allowAuthenticated
      ? (argv: unknown, opts?: unknown) =>
          providers.cli
            ? providers.cli.call(
                Array.isArray(argv) ? argv.map(String) : [],
                (opts ?? {}) as { bodyFileJson?: Record<string, unknown> },
              )
            : missingCli("call")()
      : authBlocked("xbox.call"),
  };

  return bindings;
}

/**
 * Shared guest bootstrap prelude that wraps the host RPC functions into ergonomic namespaces
 * (`env`, `find`, `describe`, `catalog`, `docs`, `gdk`, `playfab`, `xbox`, `results`)
 * for both QuickJS and Cloudflare Dynamic Workers.
 */
export const GUEST_RUNTIME_PRELUDE = `
const env = await __host("__getEnv");
const find = (q, opts) => __host("__find", q, opts);
const describe = (id, depth) => __host("__describe", id, depth);
const catalog = {
  services: () => __host("__catalogServices"),
  searchPlayFab: (q, opts) => __host("__catalogSearchPlayFab", q, opts),
  getOp: (idOrPath) => __host("__catalogGetOp", idOrPath),
  resolveSchema: (name, depth) => __host("__catalogResolveSchema", name, depth),
  searchCli: (q, limit) => __host("__catalogSearchCli", q, limit),
  searchSamples: (q, opts) => __host("__catalogSearchSamples", q, opts),
};
const docs = {
  search: (q, opts) => __host("__docsSearch", q, opts),
  read: (path, opts) => __host("__docsRead", path, opts),
  queryFs: (cmd) => __host("__docsQueryFs", cmd),
};
const gdk = {
  editions: () => __host("__gdkEditions"),
  resolve: (opts) => __host("__gdkResolve", opts),
  headers: {
    find: (opts) => __host("__gdkFindHeaders", opts),
  },
  docs: {
    search: (opts) => __host("__gdkSearchDocs", opts),
    read: (opts) => __host("__gdkReadDoc", opts),
  },
  hresult: (code) => __host("__gdkHResult", code),
  samples: {
    find: (opts) => __host("__gdkFindSamples", opts),
  },
  gameConfig: (opts) => __host("__gdkGameConfig", opts),
  buildPlan: (opts) => __host("__gdkBuildPlan", opts),
};
const results = {
  get: (id) => __host("__resultsGet", id),
};
const xbox = {
  status: () => __host("__xboxStatus"),
  context: () => __host("__xboxContext"),
  describe: (cmd) => __host("__xboxDescribe", cmd),
  call: (argv, opts) => __host("__xboxCall", argv, opts),
};
const playfabBase = {
  request: (path, body, opts) => __host("__playfabRequest", path, body, opts),
  paginate: (path, body, opts) => __host("__playfabPaginate", path, body, opts),
};
const playfab = new Proxy(playfabBase, {
  get(target, prop) {
    if (prop in target || typeof prop !== "string") return target[prop];
    const svc = prop.charAt(0).toUpperCase() + prop.slice(1);
    return new Proxy({}, {
      get(_t, opName) {
        if (typeof opName !== "string") return undefined;
        return (body, opts) => __host("__playfabRequest", "/" + svc + "/" + opName, body || {}, opts);
      }
    });
  }
});
`;

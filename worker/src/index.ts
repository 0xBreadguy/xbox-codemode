import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createXboxMcpServer, XBOX_CODEMODE_VERSION, XboxCatalog } from "@xbox-codemode/core";
import { PlayFabHttpProvider, XboxDocsProvider } from "@xbox-codemode/providers";
import { DynamicWorkerExecutor, type WorkerLoaderBinding } from "./dynamic-executor.js";

export interface WorkerEnv {
  /** Optional Cloudflare Dynamic Worker Loader binding (Paid plan, wrangler.codemode.jsonc). */
  LOADER?: WorkerLoaderBinding;
  /** Bearer token required on /mcp requests. Mandatory whenever PlayFab credentials are set. */
  XBOX_CODEMODE_BEARER_TOKEN?: string;
  /** Legacy alias for XBOX_CODEMODE_BEARER_TOKEN. */
  XBOX_MCP_BEARER_TOKEN?: string;
  /** Default PlayFab TitleId for this BYO Worker. */
  PLAYFAB_TITLE_ID?: string;
  /** PlayFab Title Secret Key (keep in Wrangler Secrets, never committed). */
  PLAYFAB_SECRET_KEY?: string;
  /** PlayFab Title Entity Token (keep in Wrangler Secrets, never committed). */
  PLAYFAB_ENTITY_TOKEN?: string;
  /** Set to "1" to opt into mutating PlayFab operations (default: read-only). */
  XBOX_CODEMODE_ALLOW_WRITES?: string;
  /** Legacy alias for XBOX_CODEMODE_ALLOW_WRITES. */
  XBOX_MCP_ALLOW_WRITES?: string;
  /** Optional output token cap (default: 6000). */
  XBOX_CODEMODE_MAX_TOKENS?: string;
  /** Legacy alias for XBOX_CODEMODE_MAX_TOKENS. */
  XBOX_MCP_MAX_TOKENS?: string;
  /** Set to "1" to disable live docs.xbox.com fetching and use bundled index only. */
  XBOX_CODEMODE_OFFLINE_DOCS_ONLY?: string;
  /** Legacy alias for XBOX_CODEMODE_OFFLINE_DOCS_ONLY. */
  XBOX_MCP_OFFLINE_DOCS_ONLY?: string;
}

const SHARED_CATALOG = new XboxCatalog();

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept, Mcp-Session-Id",
};

function constantTimeEquals(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

const MAX_MCP_REQUEST_BYTES = 256 * 1024;

function checkAuth(request: Request, env: WorkerEnv): Response | null {
  const hasPlayFabCreds = Boolean(env.PLAYFAB_SECRET_KEY || env.PLAYFAB_ENTITY_TOKEN);
  const allowWrites = (env.XBOX_CODEMODE_ALLOW_WRITES ?? env.XBOX_MCP_ALLOW_WRITES) === "1";
  const configuredToken = (env.XBOX_CODEMODE_BEARER_TOKEN ?? env.XBOX_MCP_BEARER_TOKEN)?.trim();

  // Fail closed if production PlayFab credentials OR write mode are enabled without a bearer token.
  if ((hasPlayFabCreds || allowWrites) && !configuredToken) {
    return jsonResponse(
      {
        error: "MISCONFIGURED_AUTH",
        message:
          "Refusing to serve PlayFab credentials or write mode without authentication. Set XBOX_CODEMODE_BEARER_TOKEN via `wrangler secret put XBOX_CODEMODE_BEARER_TOKEN`.",
      },
      503,
    );
  }

  if (!configuredToken) {
    return null; // Public read-only catalog & docs mode
  }

  const header = request.headers.get("Authorization") ?? "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match?.[1] || !constantTimeEquals(match[1].trim(), configuredToken)) {
    return jsonResponse(
      {
        error: "UNAUTHORIZED",
        message: "Missing or invalid Authorization: Bearer <token> header.",
      },
      401,
    );
  }
  return null;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
    },
  });
}

function withCors(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) {
    headers.set(k, v);
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

export function createWorkerHandler(fetchOverride?: typeof fetch) {
  return {
    async fetch(request: Request, env: WorkerEnv): Promise<Response> {
      const url = new URL(request.url);
      const mode = env.LOADER ? "worker-codemode" : "worker-lite";

      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }

      if (url.pathname === "/" && request.method === "GET") {
        return jsonResponse({
          name: "xbox-codemode",
          mode,
          mcpEndpoint: "/mcp",
          authRequired: Boolean(
            env.XBOX_CODEMODE_BEARER_TOKEN ||
              env.XBOX_MCP_BEARER_TOKEN ||
              env.PLAYFAB_SECRET_KEY ||
              env.PLAYFAB_ENTITY_TOKEN,
          ),
          allowWrites: (env.XBOX_CODEMODE_ALLOW_WRITES ?? env.XBOX_MCP_ALLOW_WRITES) === "1",
          catalog: SHARED_CATALOG.index.sources,
          note:
            mode === "worker-lite"
              ? "Running in Free-tier Lite Mode (search_xbox, describe_xbox, execute_playfab). Deploy with wrangler.codemode.jsonc on Workers Paid for full 2-tool Dynamic Worker Code Mode."
              : "Running in Paid-tier Dynamic Worker Code Mode (search + execute).",
        });
      }

      if (url.pathname === "/health" && request.method === "GET") {
        return jsonResponse({ ok: true, mode });
      }

      if (url.pathname !== "/mcp") {
        return jsonResponse({ error: "NOT_FOUND", message: "MCP endpoint is at /mcp." }, 404);
      }

      const authFailure = checkAuth(request, env);
      if (authFailure) return authFailure;

      const contentLength = Number(request.headers.get("content-length") ?? 0);
      if (Number.isFinite(contentLength) && contentLength > MAX_MCP_REQUEST_BYTES) {
        return jsonResponse(
          { error: "PAYLOAD_TOO_LARGE", message: `Request body exceeds ${MAX_MCP_REQUEST_BYTES} byte limit.` },
          413,
        );
      }

      // Guard against chunked/missing Content-Length oversized payloads before MCP/Zod parsing
      let boundedRequest = request;
      if (request.method === "POST") {
        const bodyBytes = await request.arrayBuffer();
        if (bodyBytes.byteLength > MAX_MCP_REQUEST_BYTES) {
          return jsonResponse(
            { error: "PAYLOAD_TOO_LARGE", message: `Request body exceeds ${MAX_MCP_REQUEST_BYTES} byte limit.` },
            413,
          );
        }
        boundedRequest = new Request(request.url, {
          method: request.method,
          headers: request.headers,
          body: bodyBytes,
        });
      }

      const allowWrites = (env.XBOX_CODEMODE_ALLOW_WRITES ?? env.XBOX_MCP_ALLOW_WRITES) === "1";
      const parsedMax = Number(env.XBOX_CODEMODE_MAX_TOKENS ?? env.XBOX_MCP_MAX_TOKENS ?? 6000);
      const maxTokens = Number.isFinite(parsedMax) && parsedMax >= 500 ? Math.min(parsedMax, 50_000) : 6000;

      const playfab = new PlayFabHttpProvider({
        catalog: SHARED_CATALOG,
        titleId: env.PLAYFAB_TITLE_ID,
        secretKey: env.PLAYFAB_SECRET_KEY,
        entityToken: env.PLAYFAB_ENTITY_TOKEN,
        allowWrites,
        fetchImpl: fetchOverride,
      });

      const docs = new XboxDocsProvider({
        catalog: SHARED_CATALOG,
        liveProxy: (env.XBOX_CODEMODE_OFFLINE_DOCS_ONLY ?? env.XBOX_MCP_OFFLINE_DOCS_ONLY) !== "1",
        fetchImpl: fetchOverride,
      });

      const executor = env.LOADER ? new DynamicWorkerExecutor(env.LOADER) : undefined;
      const { server } = createXboxMcpServer({
        providers: {
          mode,
          allowWrites,
          confidentiality: "public-only",
          maxTokens,
          playfab,
          docs,
        },
        executor,
        catalog: SHARED_CATALOG,
        version: XBOX_CODEMODE_VERSION,
      });

      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });

      await server.connect(transport);
      try {
        const res = await transport.handleRequest(boundedRequest);
        return withCors(res);
      } finally {
        await transport.close();
        await server.close();
      }
    },
  };
}

export default createWorkerHandler();

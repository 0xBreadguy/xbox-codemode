import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../../..");
const CACHE_DIR = resolve(REPO_ROOT, ".cache/spec");
const OUT_DIR = resolve(REPO_ROOT, "packages/core/src/generated");
const CATALOG_VERSION = "1.0.0";

export type PlayFabAuthMode = "secretKey" | "entityToken" | "sessionTicket" | "none";
export type OperationEffect = "read" | "write" | "auth-token";

export interface CompactSchema {
  t?: string;
  p?: Record<string, CompactSchema>;
  r?: string[];
  i?: CompactSchema;
  a?: CompactSchema | boolean;
  e?: string[];
  $?: string;
  d?: string;
  f?: string;
}

export interface PlayFabOpEntry {
  id: string;
  service: string;
  op: string;
  method: string;
  path: string;
  auth: PlayFabAuthMode[];
  entra: boolean;
  effect: OperationEffect;
  summary: string;
  tags: string[];
  req?: string;
  res?: string;
}

export interface XboxCliCommandEntry {
  command: string;
  summary: string;
  experimental: boolean;
  docPath: string;
  readSubcommands: string[];
  writeSubcommands: string[];
}

export interface XboxDocEntry {
  title: string;
  path: string;
  summary: string;
  section: string;
}

export interface GdkSampleEntry {
  name: string;
  category: string;
  path: string;
  description: string;
  console: boolean;
  pc: boolean;
}

export interface CatalogIndex {
  version: string;
  compiledAt: string;
  sources: {
    playfabCommit: string;
    playfabSpecCount: number;
    playfabOpCount: number;
    docsCount: number;
    cliCommandCount: number;
    gdkSampleCount: number;
    sha256: string;
  };
  playfab: PlayFabOpEntry[];
  cli: XboxCliCommandEntry[];
  docs: XboxDocEntry[];
  samples: GdkSampleEntry[];
}

const TOKEN_MINT_PATTERNS = [
  /token/i,
  /^LoginWith/i,
  /^Authenticate/i,
  /^RegisterPlayFabUser/i,
  /^RegisterWith/i,
  /UploadUrl/i,
  /DownloadUrl/i,
  /TelemetryKey/i,
  /SharedSecret/i,
  /Credentials$/i,
  /SecretKey/i,
  /RemoteLogin/i,
  /OpenIdConnection/i,
];

const READ_PREFIXES = [
  "Get",
  "List",
  "Search",
  "Find",
  "Check",
  "Describe",
  "Query",
  "Lookup",
  "Count",
  "Fetch",
  "Inspect",
  "Validate",
  "Preview",
  "Evaluate",
];

// Explicit overrides where a Get*/Validate*-style name mutates state or returns sensitive URLs/keys.
const NON_READ_OVERRIDES = new Set([
  "GetEntityToken",
  "GetPhotonAuthenticationToken",
  "GetContentUploadUrl",
  "GetAssetUploadUrl",
  "GetAssetDownloadUrl",
  "GetTelemetryKey",
  "GetPlayerSharedSecrets",
  "GetTitlePublicKey",
  "ValidateAmazonIAPReceipt",
  "ValidateGooglePlayPurchase",
  "ValidateIOSReceipt",
  "ValidateWindowsStoreReceipt",
  "ValidateMatchmakingTicket",
  "ExportPlayersInSegment",
  "ResolvePurchaseDispute",
]);

function classifyEffect(service: string, opName: string): OperationEffect {
  if (TOKEN_MINT_PATTERNS.some((re) => re.test(opName))) {
    // Read-only token validation without issuing a new token
    if (opName === "ValidateEntityToken") {
      return "read";
    }
    return "auth-token";
  }
  if (NON_READ_OVERRIDES.has(opName)) {
    return /Token|UploadUrl|DownloadUrl|Key|Secret/i.test(opName) ? "auth-token" : "write";
  }
  void service;
  if (READ_PREFIXES.some((prefix) => opName.startsWith(prefix))) {
    return "read";
  }
  return "write";
}

function cleanText(raw: string | undefined, maxLen = 180): string {
  if (!raw) return "";
  const cleaned = raw
    .replace(/<[^>]+>/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

function normalizeAuth(
  security: Array<Record<string, unknown>> | undefined,
  requestDetails: string | undefined,
): PlayFabAuthMode[] {
  const modes = new Set<PlayFabAuthMode>();
  for (const entry of security ?? []) {
    for (const key of Object.keys(entry)) {
      if (key === "SecretKey") modes.add("secretKey");
      else if (key === "EntityToken") modes.add("entityToken");
      else if (key === "SessionTicket") modes.add("sessionTicket");
      else if (key === "None") modes.add("none");
    }
  }
  if (requestDetails) {
    if (/X-SecretKey/i.test(requestDetails)) modes.add("secretKey");
    if (/X-EntityToken/i.test(requestDetails)) modes.add("entityToken");
    if (/X-Authentication/i.test(requestDetails)) modes.add("sessionTicket");
  }
  if (modes.size > 1 && modes.has("none") && requestDetails && /must be called with/i.test(requestDetails)) {
    modes.delete("none");
  }
  if (modes.size === 0) modes.add("none");
  return [...modes];
}

function isEntraSupported(service: string, auth: PlayFabAuthMode[], opName: string): boolean {
  // Per Xbox CLI docs: CLI uses Entra ID in place of Title SecretKey or Title EntityToken.
  // Player-only SessionTicket or Client login APIs are not authorized via Entra ID.
  if (service === "Client") return false;
  if (auth.includes("secretKey")) return true;
  if (auth.includes("entityToken") && !/^LoginWith/i.test(opName)) return true;
  return false;
}

async function fetchTextCached(url: string, cacheKey: string, offline: boolean): Promise<string> {
  mkdirSync(CACHE_DIR, { recursive: true });
  const cachePath = resolve(CACHE_DIR, cacheKey);
  if (offline && existsSync(cachePath)) {
    return readFileSync(cachePath, "utf8");
  }
  const maxAttempts = 3;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "xbox-mcp-spec-compiler/0.1.0" },
      });
      if (res.ok) {
        const text = await res.text();
        writeFileSync(cachePath, text, "utf8");
        return text;
      }
      lastError = new Error(`Failed to fetch ${url}: HTTP ${res.status}`);
      if (res.status !== 429 && res.status < 500) {
        break;
      }
    } catch (err) {
      lastError = err;
    }
    if (attempt < maxAttempts) {
      await new Promise((r) => setTimeout(r, attempt * 1000));
    }
  }
  if (existsSync(cachePath)) {
    return readFileSync(cachePath, "utf8");
  }
  throw lastError instanceof Error ? lastError : new Error(`Failed to fetch ${url}`);
}

interface RawSwagger {
  paths?: Record<string, Record<string, RawSwaggerOp>>;
  parameters?: Record<string, { schema?: RawSchema }>;
  responses?: Record<string, { schema?: RawSchema }>;
  definitions?: Record<string, RawSchema>;
}

interface RawSwaggerOp {
  operationId?: string;
  tags?: string[];
  summary?: string;
  description?: string;
  parameters?: Array<{ $ref?: string; in?: string; schema?: RawSchema }>;
  responses?: Record<string, { $ref?: string; schema?: RawSchema }>;
  security?: Array<Record<string, unknown>>;
  "x-requestDetails"?: string;
}

interface RawSchema {
  $ref?: string;
  type?: string;
  format?: string;
  description?: string;
  enum?: string[];
  required?: string[];
  properties?: Record<string, RawSchema>;
  items?: RawSchema;
  additionalProperties?: RawSchema | boolean;
  allOf?: RawSchema[];
}

function refName(ref: string): string {
  const parts = ref.split("/");
  return parts[parts.length - 1] ?? ref;
}

function compactSchema(
  raw: RawSchema | undefined,
  resolveDefKey: (localName: string) => string,
  depth = 0,
): CompactSchema {
  if (!raw) return {};
  if (raw.$ref) {
    return { $: resolveDefKey(refName(raw.$ref)) };
  }
  const out: CompactSchema = {};
  if (raw.type) out.t = raw.type;
  if (raw.format) out.f = raw.format;
  if (raw.enum && raw.enum.length > 0) out.e = raw.enum.map(String);
  if (raw.required && raw.required.length > 0) out.r = [...raw.required].sort();
  if (depth === 0 && raw.description) {
    const d = cleanText(raw.description, 120);
    if (d) out.d = d;
  }
  if (raw.properties) {
    const props: Record<string, CompactSchema> = {};
    for (const [k, v] of Object.entries(raw.properties)) {
      const compacted = compactSchema(v, resolveDefKey, depth + 1);
      if (v.description && !compacted.d) {
        const d = cleanText(v.description, 90);
        if (d) compacted.d = d;
      }
      props[k] = compacted;
    }
    if (Object.keys(props).length > 0) out.p = props;
  }
  if (raw.items) {
    out.i = compactSchema(raw.items, resolveDefKey, depth + 1);
  }
  if (raw.additionalProperties !== undefined) {
    out.a =
      typeof raw.additionalProperties === "boolean"
        ? raw.additionalProperties
        : compactSchema(raw.additionalProperties, resolveDefKey, depth + 1);
  }
  if (raw.allOf && raw.allOf.length > 0) {
    // Flatten single-entry allOf or merge properties
    if (raw.allOf.length === 1 && raw.allOf[0]) {
      return compactSchema(raw.allOf[0], resolveDefKey, depth);
    }
    const mergedProps: Record<string, CompactSchema> = { ...(out.p ?? {}) };
    for (const sub of raw.allOf) {
      const c = compactSchema(sub, resolveDefKey, depth + 1);
      if (c.p) Object.assign(mergedProps, c.p);
      else if (c.$ && !out.$) out.$ = c.$;
    }
    if (Object.keys(mergedProps).length > 0) out.p = mergedProps;
  }
  return out;
}

function extractBodySchemaRef(
  swagger: RawSwagger,
  op: RawSwaggerOp,
  resolveDefKey: (localName: string) => string,
): string | undefined {
  for (const param of op.parameters ?? []) {
    let schema = param.schema;
    if (param.$ref) {
      const pName = refName(param.$ref);
      schema = swagger.parameters?.[pName]?.schema;
    }
    if (schema?.$ref) {
      return resolveDefKey(refName(schema.$ref));
    }
  }
  return undefined;
}

function extractResponseDataSchemaRef(
  swagger: RawSwagger,
  op: RawSwaggerOp,
  resolveDefKey: (localName: string) => string,
): string | undefined {
  const okResp = op.responses?.["200"];
  if (!okResp) return undefined;
  let schema = okResp.schema;
  if (okResp.$ref) {
    const rName = refName(okResp.$ref);
    schema = swagger.responses?.[rName]?.schema;
  }
  if (!schema) return undefined;
  // Unwrap PlayFab envelope { code, status, data: { $ref: "#/definitions/..." } }
  if (schema.$ref) {
    const wrapperName = refName(schema.$ref);
    const wrapperDef = swagger.definitions?.[wrapperName];
    const dataRef = wrapperDef?.properties?.data?.$ref;
    if (dataRef) return resolveDefKey(refName(dataRef));
    return resolveDefKey(wrapperName);
  }
  const directDataRef = schema.properties?.data?.$ref;
  if (directDataRef) return resolveDefKey(refName(directDataRef));
  return undefined;
}

function parseLlmsTxt(text: string): XboxDocEntry[] {
  const entries: XboxDocEntry[] = [];
  const seen = new Set<string>();
  const lineRe = /^-\s+\[([^\]]+)\]\((https:\/\/docs\.xbox\.com([^)]+))\)(?::\s*(.*))?$/;
  for (const line of text.split(/\r?\n/)) {
    const m = line.trim().match(lineRe);
    if (!m) continue;
    const title = (m[1] ?? "").trim();
    const rawPath = (m[3] ?? "").trim().replace(/\.md$/, "");
    const summary = cleanText(m[4] ?? "", 180);
    if (!rawPath || seen.has(rawPath)) continue;
    seen.add(rawPath);
    const section = rawPath.split("/").filter(Boolean)[0] ?? "root";
    entries.push({ title, path: rawPath, summary, section });
  }
  return entries;
}

const CLI_READ_WRITE_MAP: Record<string, { read: string[]; write: string[] }> = {
  auth: { read: ["status"], write: ["login", "logout"] },
  context: { read: ["get", "list"], write: ["set", "unset"] },
  game: { read: ["list", "get"], write: ["create"] },
  seller: { read: ["list"], write: [] },
  sandbox: { read: ["list", "get"], write: ["create"] },
  audience: { read: ["list", "get"], write: ["create", "update"] },
  package: { read: ["list", "get"], write: [] },
  playtest: { read: ["list", "get", "diff"], write: ["create", "update", "publish", "delete"] },
  "store-listing": { read: ["get"], write: [] },
  pc: { read: ["sandbox get"], write: ["sandbox set"] },
  "test-account": { read: ["list", "get", "status"], write: ["create", "update", "delete"] },
  playfab: { read: ["title-data get", "api (read ops)"], write: ["title-data set", "api (write ops)", "file upload", "file delete"] },
  xbl: { read: ["config list", "config get"], write: ["config set", "config publish"] },
  info: { read: [""], write: [] },
  help: { read: [""], write: [] },
};

function parseXboxCliCommands(md: string): XboxCliCommandEntry[] {
  const commands: XboxCliCommandEntry[] = [];
  const rowRe = /^\|\s*\[`([^`]+)`\]\((https:\/\/docs\.xbox\.com([^)]+))\)\s*\|\s*(.+?)\s*\|$/;
  for (const line of md.split(/\r?\n/)) {
    const m = line.trim().match(rowRe);
    if (!m) continue;
    const command = (m[1] ?? "").trim();
    const docPath = (m[3] ?? "").trim().replace(/\.md$/, "");
    const rawDesc = (m[4] ?? "").trim();
    const experimental = /\(Experimental\)/i.test(rawDesc);
    const summary = cleanText(rawDesc.replace(/\(Experimental\)/gi, ""), 160);
    const rw = CLI_READ_WRITE_MAP[command] ?? { read: [], write: [] };
    commands.push({
      command,
      summary,
      experimental,
      docPath,
      readSubcommands: rw.read,
      writeSubcommands: rw.write,
    });
  }
  return commands;
}

function parseGdkSamples(md: string): GdkSampleEntry[] {
  const samples: GdkSampleEntry[] = [];
  let category = "General";
  for (const line of md.split(/\r?\n/)) {
    const trimmed = line.trim();
    const heading = trimmed.match(/^###\s+(.+)$/);
    if (heading?.[1]) {
      category = heading[1].trim();
      continue;
    }
    if (!trimmed.startsWith("|")) continue;
    const cols = trimmed.split("|").slice(1, -1).map((c) => c.trim());
    if (cols.length < 4) continue;
    const linkMatch = (cols[0] ?? "").match(/^\[(.+?)\]\(([^)]+)\)$/);
    if (!linkMatch) continue;
    const name = (linkMatch[1] ?? "").replace(/^__+|__+$/g, "").replace(/^\*\*|\*\*$/g, "").trim();
    const path = (linkMatch[2] ?? "").trim();
    const description = cleanText(cols[1] ?? "", 180);
    const consoleSupported = /✓|yes|x/i.test(cols[2] ?? "");
    const pcSupported = /✓|yes|x/i.test(cols[3] ?? "");
    if (!name || name === "Sample") continue;
    samples.push({
      name,
      category,
      path,
      description,
      console: consoleSupported,
      pc: pcSupported,
    });
  }
  return samples;
}

export function resolveCompiledAt(
  existingIndex: Partial<CatalogIndex> | null | undefined,
  next: { version: string; playfabCommit: string; sha256: string },
  now: () => string = () => new Date().toISOString(),
): string {
  if (
    existingIndex &&
    existingIndex.version === next.version &&
    existingIndex.sources?.playfabCommit === next.playfabCommit &&
    existingIndex.sources?.sha256 === next.sha256 &&
    typeof existingIndex.compiledAt === "string" &&
    existingIndex.compiledAt.length > 0
  ) {
    return existingIndex.compiledAt;
  }
  return now();
}

async function main(): Promise<void> {
  const offline = process.argv.includes("--offline");
  console.error(`[spec] Compiling Xbox + PlayFab catalog (offline=${offline})...`);

  // 1. Resolve pinned PlayFab/API_Specs commit + file listing
  const commitJson = JSON.parse(
    await fetchTextCached(
      "https://api.github.com/repos/PlayFab/API_Specs/commits/master",
      "playfab-commit.json",
      offline,
    ),
  ) as { sha: string };
  const playfabCommit = commitJson.sha;

  const filesJson = JSON.parse(
    await fetchTextCached(
      `https://api.github.com/repos/PlayFab/API_Specs/contents/Swagger/PlayFab?ref=${playfabCommit}`,
      "playfab-files.json",
      offline,
    ),
  ) as Array<{ name: string; download_url: string }>;

  const swaggerFiles = filesJson
    .filter((f) => f.name.endsWith(".swagger.json"))
    .sort((a, b) => a.name.localeCompare(b.name));

  // Global deduplicated schema table
  const globalSchemas: Record<string, CompactSchema> = {};
  const globalHashes = new Map<string, string>(); // key -> structural hash

  const ops: PlayFabOpEntry[] = [];
  const seenOpIds = new Set<string>();

  for (const file of swaggerFiles) {
    const service = file.name.replace(/\.swagger\.json$/, "");
    const rawText = await fetchTextCached(
      `https://raw.githubusercontent.com/PlayFab/API_Specs/${playfabCommit}/Swagger/PlayFab/${file.name}`,
      `swagger-${file.name}`,
      offline,
    );
    const swagger = JSON.parse(rawText) as RawSwagger;
    const defs = swagger.definitions ?? {};

    // Two-pass key assignment so collisions get namespaced as Service.Name
    const localKeyMap = new Map<string, string>();
    // First determine canonical key for each def in this spec
    for (const [defName, defSchema] of Object.entries(defs)) {
      if (defName === "ApiErrorWrapper" || defName.endsWith("Response") && defSchema.properties?.code && defSchema.properties?.status && defSchema.properties?.data) {
        // Skip envelope wrappers (we unwrap `data` directly)
        continue;
      }
      // Compute provisional compact schema using plain names for structural comparison
      const provisional = compactSchema(defSchema, (n) => n);
      const hash = createHash("sha256").update(JSON.stringify(provisional)).digest("hex").slice(0, 16);
      const existingHash = globalHashes.get(defName);
      if (!existingHash || existingHash === hash) {
        localKeyMap.set(defName, defName);
        globalHashes.set(defName, hash);
      } else {
        const scoped = `${service}.${defName}`;
        localKeyMap.set(defName, scoped);
        globalHashes.set(scoped, hash);
      }
    }

    const resolveKey = (n: string): string => localKeyMap.get(n) ?? n;

    // Second pass: write compacted schemas with resolved keys
    for (const [defName, defSchema] of Object.entries(defs)) {
      const targetKey = localKeyMap.get(defName);
      if (!targetKey) continue;
      if (!globalSchemas[targetKey]) {
        globalSchemas[targetKey] = compactSchema(defSchema, resolveKey);
      }
    }

    // Extract operations
    for (const [path, methods] of Object.entries(swagger.paths ?? {})) {
      for (const [method, rawOp] of Object.entries(methods)) {
        if (!["get", "post", "put", "patch", "delete"].includes(method.toLowerCase())) continue;
        const opName = rawOp.operationId ?? path.split("/").filter(Boolean).pop() ?? "Unknown";
        const id = `${service}.${opName}`;
        if (seenOpIds.has(id)) continue;
        seenOpIds.add(id);

        const auth = normalizeAuth(rawOp.security, rawOp["x-requestDetails"]);
        const effect = classifyEffect(service, opName);
        const entra = isEntraSupported(service, auth, opName);
        const summary = cleanText(rawOp.summary ?? rawOp.description, 170);
        const req = extractBodySchemaRef(swagger, rawOp, resolveKey);
        const res = extractResponseDataSchemaRef(swagger, rawOp, resolveKey);

        ops.push({
          id,
          service,
          op: opName,
          method: method.toUpperCase(),
          path,
          auth,
          entra,
          effect,
          summary,
          tags: rawOp.tags ?? [service],
          ...(req ? { req } : {}),
          ...(res ? { res } : {}),
        });
      }
    }
  }

  ops.sort((a, b) => a.id.localeCompare(b.id));

  // Prune any unreferenced schemas to keep bundle crisp
  const reachable = new Set<string>();
  const walkSchema = (s: CompactSchema | undefined): void => {
    if (!s) return;
    if (s.$) {
      if (!reachable.has(s.$)) {
        reachable.add(s.$);
        walkSchema(globalSchemas[s.$]);
      }
    }
    if (s.p) {
      for (const child of Object.values(s.p)) walkSchema(child);
    }
    if (s.i) walkSchema(s.i);
    if (s.a && typeof s.a === "object") walkSchema(s.a);
  };
  for (const op of ops) {
    if (op.req) {
      reachable.add(op.req);
      walkSchema(globalSchemas[op.req]);
    }
    if (op.res) {
      reachable.add(op.res);
      walkSchema(globalSchemas[op.res]);
    }
  }
  const prunedSchemas: Record<string, CompactSchema> = {};
  for (const key of [...reachable].sort()) {
    if (globalSchemas[key]) prunedSchemas[key] = globalSchemas[key];
  }

  // 2. Fetch Xbox docs llms.txt, Xbox CLI commands, and Xbox GDK samples
  const [llmsTxt, cliMd, samplesMd] = await Promise.all([
    fetchTextCached("https://docs.xbox.com/llms.txt", "xbox-llms.txt", offline),
    fetchTextCached("https://docs.xbox.com/tools/xbox-cli/commands.md", "xbox-cli-commands.md", offline),
    fetchTextCached(
      "https://raw.githubusercontent.com/microsoft/Xbox-GDK-Samples/main/gdk-samples-list.md",
      "xbox-gdk-samples.md",
      offline,
    ),
  ]);

  const docs = parseLlmsTxt(llmsTxt);
  const cli = parseXboxCliCommands(cliMd);
  const samples = parseGdkSamples(samplesMd);

  const schemasJson = JSON.stringify(prunedSchemas);
  const preHash = createHash("sha256")
    .update(JSON.stringify({ ops, cli, docs, samples }))
    .update(schemasJson)
    .digest("hex");

  const indexPath = resolve(OUT_DIR, "catalog-index.json");
  let existingIndex: Partial<CatalogIndex> | null = null;
  if (existsSync(indexPath)) {
    try {
      existingIndex = JSON.parse(readFileSync(indexPath, "utf8")) as Partial<CatalogIndex>;
    } catch {
      existingIndex = null;
    }
  }

  const index: CatalogIndex = {
    version: CATALOG_VERSION,
    compiledAt: resolveCompiledAt(existingIndex, {
      version: CATALOG_VERSION,
      playfabCommit,
      sha256: preHash,
    }),
    sources: {
      playfabCommit,
      playfabSpecCount: swaggerFiles.length,
      playfabOpCount: ops.length,
      docsCount: docs.length,
      cliCommandCount: cli.length,
      gdkSampleCount: samples.length,
      sha256: preHash,
    },
    playfab: ops,
    cli,
    docs,
    samples,
  };

  mkdirSync(OUT_DIR, { recursive: true });
  const indexJson = JSON.stringify(index);
  writeFileSync(indexPath, indexJson, "utf8");
  writeFileSync(resolve(OUT_DIR, "catalog-schemas.json"), schemasJson, "utf8");

  const indexGz = gzipSync(indexJson).byteLength;
  const schemasGz = gzipSync(schemasJson).byteLength;
  const totalRaw = Buffer.byteLength(indexJson) + Buffer.byteLength(schemasJson);
  const totalGz = indexGz + schemasGz;

  console.error(
    [
      `[spec] Done!`,
      `  PlayFab: ${ops.length} ops across ${swaggerFiles.length} specs (commit ${playfabCommit.slice(0, 10)})`,
      `  Schemas: ${Object.keys(prunedSchemas).length} deduplicated types`,
      `  Xbox Docs: ${docs.length} pages`,
      `  Xbox CLI: ${cli.length} top-level commands`,
      `  GDK Samples: ${samples.length} public samples`,
      `  catalog-index.json:   ${(Buffer.byteLength(indexJson) / 1024).toFixed(1)} KB raw / ${(indexGz / 1024).toFixed(1)} KB gz`,
      `  catalog-schemas.json: ${(Buffer.byteLength(schemasJson) / 1024).toFixed(1)} KB raw / ${(schemasGz / 1024).toFixed(1)} KB gz`,
      `  TOTAL:                ${(totalRaw / 1024).toFixed(1)} KB raw / ${(totalGz / 1024).toFixed(1)} KB gz`,
    ].join("\n"),
  );
}

const isMain =
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

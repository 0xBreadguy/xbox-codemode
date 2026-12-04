export type PlayFabAuthMode = "secretKey" | "entityToken" | "sessionTicket" | "none";
export type OperationEffect = "read" | "write" | "auth-token";
export type ConfidentialityTier = "public" | "private" | "secret";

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

export interface HResultInfo {
  hex: string;
  decimal: number;
  name: string;
  facility: string;
  message: string;
  source: "xberror" | "builtin" | "unknown";
}

export interface ToolHit {
  id: string;
  kind: "playfab" | "cli" | "doc" | "sample" | "gdk-header" | "gdk-doc";
  title: string;
  summary: string;
  call?: string;
  meta?: Record<string, unknown>;
}

export interface EnvSummary {
  mode: "local" | "worker-codemode" | "worker-lite";
  allowWrites: boolean;
  confidentiality: "public-only" | "private-enabled" | "all-enabled";
  playfab: {
    available: boolean;
    titleId?: string;
    transport: "entra-cli" | "direct-secret" | "direct-entity" | "none";
    reason?: string;
  };
  cli: {
    available: boolean;
    binary?: string;
    version?: string;
    reason?: string;
  };
  gdk: {
    available: boolean;
    root?: string;
    edition?: string;
    editions?: string[];
    platform?: string;
    reason?: string;
  };
  docs: {
    available: boolean;
    indexedPages: number;
    liveProxy: boolean;
  };
  catalog: CatalogIndex["sources"];
}

export type HostFunction = (...args: unknown[]) => Promise<unknown> | unknown;

export interface ExecuteResult {
  value?: unknown;
  logs: string[];
  error?: XboxErrorEnvelope;
  durationMs: number;
}

export interface Executor {
  execute(
    code: string,
    hostFns: Record<string, HostFunction>,
    options: { timeoutMs?: number; memoryLimitBytes?: number; readOnly?: boolean },
  ): Promise<ExecuteResult>;
}

export interface XboxErrorEnvelope {
  source: "playfab" | "xbox-cli" | "docs" | "gdk" | "policy" | "sandbox";
  code: string;
  message: string;
  status?: number;
  retryAfterSeconds?: number;
  exitCode?: number;
  stderrTail?: string;
  hresult?: HResultInfo;
  hint?: string;
}

export interface PlayFabProvider {
  getStatus(): EnvSummary["playfab"];
  request(options: {
    path: string;
    body?: Record<string, unknown>;
    titleId?: string;
    transport?: "auto" | "direct" | "cli";
  }): Promise<{
    data: unknown;
    transport: "direct-secret" | "direct-entity" | "entra-cli";
    titleId: string;
    path: string;
  }>;
  paginate(options: {
    path: string;
    body?: Record<string, unknown>;
    titleId?: string;
    tokenField?: string;
    itemsField?: string;
    maxPages?: number;
    maxItems?: number;
  }): Promise<{
    items: unknown[];
    pagesFetched: number;
    more: boolean;
    truncatedInPage?: boolean;
    omittedFromLastPage?: number;
    continuationToken?: string;
  }>;
}

export interface DocsProvider {
  getStatus(): EnvSummary["docs"];
  search(query: string, opts?: { limit?: number; live?: boolean }): Promise<ToolHit[]>;
  read(path: string, opts?: { maxChars?: number }): Promise<{ path: string; url: string; content: string; truncated: boolean }>;
  queryFs?(command: string): Promise<{ output: string }>;
}

export interface XboxCliProvider {
  getStatus(): EnvSummary["cli"];
  status(): Promise<unknown>;
  context(): Promise<unknown>;
  describe(command?: string): Promise<string>;
  call(argv: string[], opts?: { bodyFileJson?: Record<string, unknown> }): Promise<unknown>;
}

export interface GameConfigIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
  hresult?: string;
}

export interface GameConfigReport {
  path: string;
  identity?: { name?: string; publisher?: string; version?: string };
  titleId?: string;
  msaAppId?: string;
  storeId?: string;
  scid?: string;
  displayName?: string;
  executables: Array<{ name: string; targetDeviceFamily?: string; id?: string }>;
  advancedUserModel?: boolean;
  issues: GameConfigIssue[];
}

export interface GdkProvider {
  getStatus(): EnvSummary["gdk"];
  editions(): Promise<{ root?: string; pinned?: string; editions: string[]; latestHint?: string }>;
  resolve(opts?: { edition?: string; platform?: "pc" | "xbox" }): Promise<{
    edition: string;
    platform: "pc" | "xbox";
    includeDir: string;
    docsSource?: { kind: "dir" | "zip"; path: string };
    xberrorPath?: string;
  }>;
  findHeaders(opts: {
    symbol: string;
    edition?: string;
    platform?: "pc" | "xbox";
    limit?: number;
  }): Promise<
    Array<{
      symbol: string;
      kind: "declaration" | "reference";
      file: string;
      line: number;
      signature: string;
      docComment?: string;
      guards: string[];
      platform: "pc" | "xbox";
      edition: string;
    }>
  >;
  diffHeaders?(opts: {
    symbol: string;
    from: string;
    to: string;
    platform?: "pc" | "xbox";
  }): Promise<{
    symbol: string;
    platform: "pc" | "xbox";
    from: string;
    to: string;
    status: "unchanged" | "changed" | "added" | "removed" | "absent";
    fromDecls: Array<{ file: string; line: number; signature: string; guards: string[] }>;
    toDecls: Array<{ file: string; line: number; signature: string; guards: string[] }>;
  }>;
  headerParity?(opts: {
    symbols: string[];
    edition?: string;
  }): Promise<
    Array<{
      symbol: string;
      edition: string;
      pc: boolean;
      xbox: boolean;
      parity: "both" | "pc-only" | "xbox-only" | "neither";
      pcFile?: string;
      xboxFile?: string;
    }>
  >;
  searchDocs(opts: {
    query: string;
    edition?: string;
    limit?: number;
  }): Promise<
    Array<{
      id: string;
      title: string;
      classification: ConfidentialityTier;
      edition: string;
      snippet: string;
      source: "dir" | "zip";
    }>
  >;
  readDoc(opts: { id: string; edition?: string; maxChars?: number }): Promise<{
    id: string;
    title: string;
    classification: ConfidentialityTier;
    edition: string;
    content: string;
    truncated: boolean;
  }>;
  hresult(code: string | number): Promise<HResultInfo>;
  findSamples(opts: { query: string; platform?: "pc" | "console"; limit?: number }): Promise<
    Array<GdkSampleEntry & { localPath?: string; githubUrl: string }>
  >;
  gameConfig?(opts?: { path?: string }): Promise<GameConfigReport>;
  buildPlan(opts: {
    solution: string;
    edition?: string;
    platform?: "Gaming.Desktop.x64" | "Gaming.Xbox.Scarlett.x64" | "Gaming.Xbox.XboxOne.x64";
    configuration?: "Debug" | "Release" | "Profile";
    vs?: "GamingDesktopVS2026" | "GamingDesktopVS2022";
  }): Promise<{
    edition: string;
    command: string;
    notes: string[];
  }>;
}

export interface ServerProviders {
  mode: EnvSummary["mode"];
  allowWrites: boolean;
  confidentiality: EnvSummary["confidentiality"];
  maxTokens?: number;
  playfab: PlayFabProvider;
  docs: DocsProvider;
  cli?: XboxCliProvider;
  gdk?: GdkProvider;
}

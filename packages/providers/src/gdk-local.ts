import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { unzipSync } from "fflate";
import {
  isTierAllowed,
  lookupBuiltinHResult,
  normalizeHResult,
  parseGdkPermissionedType,
  type ConfidentialityTier,
  type EnvSummary,
  type GameConfigReport,
  type GdkProvider,
  type GdkSampleEntry,
  type HResultInfo,
  type XboxCatalog,
  type XboxErrorEnvelope,
} from "@xbox-codemode/core";
import { locateAndInspectGameConfig } from "./game-config.js";
import { resolveExecutable, type ExecFileRunner } from "./xbox-cli.js";

const execFileAsync = promisify(execFile);

const EDITION_DIR_RE = /^\d{6}$/;
const MAX_HEADER_FILES = 2500;
const MAX_HEADER_BYTES = 1024 * 1024;
const MAX_ZIP_COMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_ZIP_DECOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 5000;
const MAX_DOC_FILE_BYTES = 1024 * 1024;
const MAX_DOC_DIR_TOTAL_BYTES = 32 * 1024 * 1024;

export interface GdkLocalProviderOptions {
  catalog: XboxCatalog;
  gameDkRoot?: string;
  pinnedEdition?: string;
  defaultPlatform?: "pc" | "xbox";
  docsDir?: string;
  samplesDir?: string;
  xberrorPath?: string;
  execRunner?: ExecFileRunner;
  workspaceRoot?: string;
  confidentiality: EnvSummary["confidentiality"];
}

interface IndexedGdkDoc {
  id: string;
  title: string;
  classification: ConfidentialityTier;
  edition: string;
  source: "dir" | "zip";
  content: string;
}

export class GdkLocalProvider implements GdkProvider {
  private readonly root: string | undefined;
  private readonly pinnedEdition: string | undefined;
  private readonly defaultPlatform: "pc" | "xbox";
  private readonly docsDirOverride: string | undefined;
  private readonly samplesDir: string | undefined;
  private readonly xberrorBinary: string | null;
  private readonly docIndexCache = new Map<string, IndexedGdkDoc[]>();

  constructor(private readonly opts: GdkLocalProviderOptions) {
    const rawRoot =
      opts.gameDkRoot ??
      process.env.XBOX_CODEMODE_GAMEDK_ROOT ??
      process.env.XBOX_MCP_GAMEDK_ROOT ??
      process.env.GameDK;
    this.root = rawRoot && existsSync(rawRoot) ? realpathSync(rawRoot) : undefined;
    this.pinnedEdition =
      opts.pinnedEdition ?? process.env.XBOX_CODEMODE_GDK_EDITION ?? process.env.XBOX_MCP_GDK_EDITION;
    this.defaultPlatform = opts.defaultPlatform ?? "pc";
    this.docsDirOverride =
      opts.docsDir ?? process.env.XBOX_CODEMODE_GDK_DOCS_DIR ?? process.env.XBOX_MCP_GDK_DOCS_DIR;
    this.samplesDir =
      opts.samplesDir ?? process.env.XBOX_CODEMODE_GDK_SAMPLES_DIR ?? process.env.XBOX_MCP_GDK_SAMPLES_DIR;

    const xberrorCandidate =
      opts.xberrorPath ??
      process.env.XBOX_CODEMODE_XBERROR_PATH ??
      process.env.XBOX_MCP_XBERROR_PATH ??
      (this.root ? findXbErrorInRoot(this.root) : undefined);
    this.xberrorBinary = opts.execRunner
      ? (xberrorCandidate ?? "xberror")
      : resolveExecutable(xberrorCandidate, "xberror");
  }

  getStatus(): EnvSummary["gdk"] {
    if (!this.root && !this.docsDirOverride) {
      return {
        available: false,
        reason:
          "No local GDK installation detected (GameDK / XBOX_CODEMODE_GAMEDK_ROOT unset). Built-in HRESULT lookup, MicrosoftGame.config inspection, and public GDK samples catalog still work.",
      };
    }
    const editions = this.discoverEditions();
    const active = this.pinnedEdition ?? editions[0];
    return {
      available: true,
      ...(this.root ? { root: this.root } : {}),
      ...(active ? { edition: active } : {}),
      editions,
      platform: this.defaultPlatform,
    };
  }

  async editions(): Promise<{ root?: string; pinned?: string; editions: string[]; latestHint?: string }> {
    const found = this.discoverEditions();
    const latestHint = process.env.GameDKCoreLatest ?? process.env.GameDKXboxLatest;
    return {
      ...(this.root ? { root: this.root } : {}),
      ...(this.pinnedEdition ? { pinned: this.pinnedEdition } : {}),
      editions: found,
      ...(latestHint ? { latestHint } : {}),
    };
  }

  async resolve(opts: { edition?: string; platform?: "pc" | "xbox" } = {}): Promise<{
    edition: string;
    platform: "pc" | "xbox";
    includeDir: string;
    docsSource?: { kind: "dir" | "zip"; path: string };
    xberrorPath?: string;
  }> {
    if (!this.root) {
      throw makeGdkError(
        "GDK_NOT_INSTALLED",
        "Local GDK root is not configured or does not exist.",
        "Set GameDK or XBOX_MCP_GAMEDK_ROOT to your GDK installation folder.",
      );
    }

    const editions = this.discoverEditions();
    const edition = opts.edition ?? this.pinnedEdition ?? (editions.length === 1 ? editions[0] : undefined);
    if (!edition) {
      throw makeGdkError(
        editions.length === 0 ? "EDITION_NOT_INSTALLED" : "EDITION_AMBIGUOUS",
        editions.length === 0
          ? `No numbered GDK editions found under "${this.root}".`
          : `Multiple GDK editions installed (${editions.join(", ")}) and none is pinned.`,
        "Set XBOX_MCP_GDK_EDITION (e.g. 261000) or pass { edition } explicitly.",
      );
    }
    if (!EDITION_DIR_RE.test(edition)) {
      throw makeGdkError("INVALID_EDITION", `Invalid GDK edition "${edition}". Expected 6-digit edition like "261000".`);
    }

    const editionRoot = assertContainedPath(this.root, join(this.root, edition));
    if (!existsSync(editionRoot)) {
      throw makeGdkError(
        "EDITION_NOT_INSTALLED",
        `GDK edition "${edition}" is not installed under "${this.root}". Available: ${editions.join(", ") || "none"}.`,
      );
    }

    const platform = opts.platform ?? this.defaultPlatform;
    if (platform === "xbox" && this.opts.confidentiality === "public-only") {
      throw makeGdkError(
        "GDKX_CONFIDENTIAL_BLOCKED",
        "GDKX console headers (xbox/include) are confidential and blocked in public-only mode.",
        "Only enable XBOX_CODEMODE_ALLOW_CONFIDENTIAL=private when using an AI tool approved by your organization for confidential GDKX content.",
      );
    }
    const includeRel = platform === "xbox" ? join("xbox", "include") : join("windows", "include");
    const includeDir = assertContainedPath(editionRoot, join(editionRoot, includeRel));

    const docsSource = this.locateDocsSource(editionRoot, edition);
    return {
      edition,
      platform,
      includeDir,
      ...(docsSource ? { docsSource } : {}),
      ...(this.xberrorBinary ? { xberrorPath: this.xberrorBinary } : {}),
    };
  }

  async findHeaders(opts: {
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
  > {
    const symbol = (opts.symbol ?? "").trim();
    if (!symbol || symbol.length > 160) {
      throw makeGdkError("INVALID_SYMBOL", "Provide a non-empty C/C++ symbol name to search for.");
    }
    const resolved = await this.resolve({ edition: opts.edition, platform: opts.platform });
    if (!existsSync(resolved.includeDir)) {
      throw makeGdkError(
        "INCLUDE_DIR_MISSING",
        `Header directory not found: "${resolved.includeDir}".`,
        `Check if the ${resolved.platform === "xbox" ? "GDKX console" : "PC Windows"} headers are installed for edition ${resolved.edition}.`,
      );
    }

    const limit = Math.min(Math.max(opts.limit ?? 15, 1), 50);
    const files = collectFilesBounded(resolved.includeDir, [".h", ".hpp", ".inl"], MAX_HEADER_FILES);
    const escaped = escapeRegExp(symbol);
    const wordRe = new RegExp(`\\b${escaped}\\b`, "i");
    const declRe = new RegExp(
      `(^|\\s)(STDAPI|HRESULT|VOID|void|bool|BOOL|int|uint\\d+_t|int\\d+_t|size_t|struct|enum|class|typedef|#define|XBOXAPI|PF_API|STDAPIV)\\b.*\\b${escaped}\\b`,
      "i",
    );

    const matches: Array<{
      symbol: string;
      kind: "declaration" | "reference";
      file: string;
      line: number;
      signature: string;
      docComment?: string;
      guards: string[];
      platform: "pc" | "xbox";
      edition: string;
    }> = [];

    for (const absFile of files) {
      let stat;
      try {
        stat = statSync(absFile);
      } catch {
        continue;
      }
      if (stat.size > MAX_HEADER_BYTES) continue;
      let text: string;
      try {
        text = readFileSync(absFile, "utf8");
      } catch {
        continue;
      }
      if (!wordRe.test(text)) continue;

      const lines = text.split(/\r?\n/);
      const guardStack: string[] = [];

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? "";
        const trimmed = line.trim();
        if (/^#\s*(if|ifdef|ifndef)\b/.test(trimmed)) {
          guardStack.push(trimmed);
        } else if (/^#\s*elif\b/.test(trimmed)) {
          if (guardStack.length > 0) guardStack[guardStack.length - 1] = trimmed;
        } else if (/^#\s*else\b/.test(trimmed)) {
          if (guardStack.length > 0) {
            guardStack[guardStack.length - 1] = `!(${guardStack[guardStack.length - 1]}) /* #else */`;
          }
        } else if (/^#\s*endif\b/.test(trimmed)) {
          guardStack.pop();
        }

        if (!wordRe.test(line)) continue;
        // Skip pure comment lines unless no other matches
        if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;

        const isDecl = declRe.test(line) || (trimmed.startsWith("#define") && wordRe.test(trimmed));
        const signature = extractSignature(lines, i);
        const docComment = extractPrecedingDocComment(lines, i);

        matches.push({
          symbol,
          kind: isDecl ? "declaration" : "reference",
          file: relative(resolved.includeDir, absFile).split(sep).join("/"),
          line: i + 1,
          signature,
          ...(docComment ? { docComment } : {}),
          guards: guardStack.slice(-3),
          platform: resolved.platform,
          edition: resolved.edition,
        });

        if (matches.length >= limit * 4) break;
      }
      if (matches.length >= limit * 4) break;
    }

    matches.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "declaration" ? -1 : 1;
      return a.file.localeCompare(b.file) || a.line - b.line;
    });
    return matches.slice(0, limit);
  }

  async diffHeaders(opts: {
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
  }> {
    const platform = opts.platform ?? this.defaultPlatform;
    const [fromHits, toHits] = await Promise.all([
      this.findHeaders({ symbol: opts.symbol, edition: opts.from, platform, limit: 10 }),
      this.findHeaders({ symbol: opts.symbol, edition: opts.to, platform, limit: 10 }),
    ]);
    const toSimple = (hits: typeof fromHits) =>
      hits
        .filter((h) => h.kind === "declaration")
        .map((h) => ({ file: h.file, line: h.line, signature: h.signature, guards: h.guards }));
    const fromDecls = toSimple(fromHits);
    const toDecls = toSimple(toHits);

    let status: "unchanged" | "changed" | "added" | "removed" | "absent";
    if (fromDecls.length === 0 && toDecls.length === 0) status = "absent";
    else if (fromDecls.length === 0) status = "added";
    else if (toDecls.length === 0) status = "removed";
    else {
      const sigKey = (list: typeof fromDecls) =>
        list.map((d) => `${d.file}:${d.signature}:${d.guards.join("|")}`).sort().join("\n");
      status = sigKey(fromDecls) === sigKey(toDecls) ? "unchanged" : "changed";
    }

    return { symbol: opts.symbol, platform, from: opts.from, to: opts.to, status, fromDecls, toDecls };
  }

  async headerParity(opts: {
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
  > {
    const symbols = Array.isArray(opts.symbols) ? opts.symbols.slice(0, 25) : [];
    const edition = opts.edition ?? this.pinnedEdition ?? this.discoverEditions()[0];
    if (!edition) {
      throw makeGdkError("EDITION_NOT_INSTALLED", "No GDK edition available for header parity check.");
    }

    const results = [];
    for (const sym of symbols) {
      const [pcHits, xboxHits] = await Promise.all([
        this.findHeaders({ symbol: sym, edition, platform: "pc", limit: 3 }).catch(() => []),
        this.findHeaders({ symbol: sym, edition, platform: "xbox", limit: 3 }).catch(() => []),
      ]);
      const pcDecl = pcHits.find((h) => h.kind === "declaration");
      const xboxDecl = xboxHits.find((h) => h.kind === "declaration");
      const pc = Boolean(pcDecl);
      const xbox = Boolean(xboxDecl);
      const parity: "both" | "pc-only" | "xbox-only" | "neither" =
        pc && xbox ? "both" : pc ? "pc-only" : xbox ? "xbox-only" : "neither";
      results.push({
        symbol: sym,
        edition,
        pc,
        xbox,
        parity,
        ...(pcDecl ? { pcFile: pcDecl.file } : {}),
        ...(xboxDecl ? { xboxFile: xboxDecl.file } : {}),
      });
    }
    return results;
  }

  async searchDocs(opts: {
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
  > {
    const query = (opts.query ?? "").trim();
    const limit = Math.min(Math.max(opts.limit ?? 12, 1), 40);
    const docs = await this.loadFilteredOfflineDocs(opts.edition);
    const tokens = query
      .toLowerCase()
      .split(/[^a-z0-9_/-]+/)
      .filter((t) => t.length >= 2);

    const scored: Array<{ doc: IndexedGdkDoc; score: number }> = [];
    for (const doc of docs) {
      if (tokens.length === 0) {
        scored.push({ doc, score: 1 });
        continue;
      }
      const lowerTitle = doc.title.toLowerCase();
      const lowerId = doc.id.toLowerCase();
      const lowerContent = doc.content.toLowerCase();
      let score = 0;
      for (const t of tokens) {
        if (lowerTitle.includes(t)) score += 5;
        if (lowerId.includes(t)) score += 3;
        if (lowerContent.includes(t)) score += 1;
      }
      if (score > 0) scored.push({ doc, score });
    }
    scored.sort((a, b) => b.score - a.score || a.doc.id.localeCompare(b.doc.id));

    return scored.slice(0, limit).map(({ doc }) => ({
      id: doc.id,
      title: doc.title,
      classification: doc.classification,
      edition: doc.edition,
      snippet: buildSnippet(doc.content, tokens[0]),
      source: doc.source,
    }));
  }

  async readDoc(opts: { id: string; edition?: string; maxChars?: number }): Promise<{
    id: string;
    title: string;
    classification: ConfidentialityTier;
    edition: string;
    content: string;
    truncated: boolean;
  }> {
    const id = (opts.id ?? "").trim();
    if (!id || id.includes("..") || id.startsWith("/") || id.includes("\\")) {
      throw makeGdkError("INVALID_DOC_ID", `Invalid offline GDK doc ID "${opts.id}".`);
    }
    const maxChars = Math.min(Math.max(opts.maxChars ?? 16_000, 500), 60_000);
    const docs = await this.loadFilteredOfflineDocs(opts.edition);
    const hit = docs.find((d) => d.id === id);
    if (!hit) {
      throw makeGdkError(
        "DOC_NOT_FOUND_OR_RESTRICTED",
        `Offline GDK doc "${id}" was not found or is excluded by confidentiality policy (${this.opts.confidentiality}).`,
        "Only permissioned-type: public docs are exposed by default.",
      );
    }
    const truncated = hit.content.length > maxChars;
    return {
      id: hit.id,
      title: hit.title,
      classification: hit.classification,
      edition: hit.edition,
      content: truncated ? hit.content.slice(0, maxChars) : hit.content,
      truncated,
    };
  }

  async hresult(code: string | number): Promise<HResultInfo> {
    const norm = normalizeHResult(code);
    if (!norm) {
      throw makeGdkError(
        "INVALID_HRESULT",
        `Could not parse HRESULT "${String(code)}". Pass hex like "0x8015DC12" or signed 32-bit decimal.`,
      );
    }

    if (this.xberrorBinary) {
      try {
        const runner =
          this.opts.execRunner ??
          ((file: string, args: string[], options: { timeout: number; maxBuffer: number; windowsHide: boolean }) =>
            execFileAsync(file, args, { ...options, shell: false }));
        const { stdout } = await runner(this.xberrorBinary, [norm.hex], {
          timeout: 5_000,
          maxBuffer: 256 * 1024,
          windowsHide: true,
        });
        const parsed = parseXbErrorOutput(stdout, norm.hex, norm.decimal);
        if (parsed) return parsed;
      } catch {
        // Fall through cleanly to built-in public table
      }
    }

    return lookupBuiltinHResult(norm.hex)!;
  }

  async findSamples(opts: { query: string; platform?: "pc" | "console"; limit?: number }): Promise<
    Array<GdkSampleEntry & { localPath?: string; githubUrl: string }>
  > {
    const hits = this.opts.catalog.searchSamples(opts.query ?? "", {
      platform: opts.platform,
      limit: opts.limit ?? 15,
    });
    return hits.map((s) => {
      let localPath: string | undefined;
      if (this.samplesDir && existsSync(this.samplesDir)) {
        const candidate = resolve(this.samplesDir, s.path);
        if (candidate.startsWith(resolve(this.samplesDir) + sep) && existsSync(candidate)) {
          localPath = candidate;
        }
      }
      return {
        ...s,
        ...(localPath ? { localPath } : {}),
        githubUrl: `https://github.com/microsoft/Xbox-GDK-Samples/tree/main/${s.path}`,
      };
    });
  }

  async gameConfig(opts: { path?: string } = {}): Promise<GameConfigReport> {
    const root = this.opts.workspaceRoot ?? process.cwd();
    return locateAndInspectGameConfig(root, opts.path);
  }

  async buildPlan(opts: {
    solution: string;
    edition?: string;
    platform?: "Gaming.Desktop.x64" | "Gaming.Xbox.Scarlett.x64" | "Gaming.Xbox.XboxOne.x64";
    configuration?: "Debug" | "Release" | "Profile";
    vs?: "GamingDesktopVS2026" | "GamingDesktopVS2022";
  }): Promise<{
    edition: string;
    command: string;
    notes: string[];
  }> {
    const solution = (opts.solution ?? "").trim();
    if (!solution || /[&|;<>^%!`"\n\r]/.test(solution)) {
      throw makeGdkError("INVALID_SOLUTION", "Provide a clean .sln / .vcxproj path with no shell metacharacters.");
    }
    const edition = opts.edition ?? this.pinnedEdition ?? this.discoverEditions()[0] ?? "261000";
    if (!EDITION_DIR_RE.test(edition)) {
      throw makeGdkError("INVALID_EDITION", `Invalid GDK edition "${edition}".`);
    }
    const platform = opts.platform ?? "Gaming.Desktop.x64";
    const config = opts.configuration ?? "Debug";
    const vs = opts.vs ?? "GamingDesktopVS2026";

    const command = `cmd /c ""%GameDK%Command Prompts\\GamingDesktopVars.cmd" ${vs} ${edition} && msbuild "${solution}" /p:Configuration=${config} /p:Platform=${platform}"`;
    return {
      edition,
      command,
      notes: [
        "Run GamingDesktopVars.cmd and msbuild in the same cmd process (environment variables do not persist across separate commands).",
        "xbox-codemode generates the build invocation rather than running arbitrary host builds inside the MCP sandbox.",
      ],
    };
  }

  private discoverEditions(): string[] {
    if (!this.root) return [];
    try {
      return readdirSync(this.root, { withFileTypes: true })
        .filter((d) => d.isDirectory() && EDITION_DIR_RE.test(d.name))
        .map((d) => d.name)
        .sort((a, b) => b.localeCompare(a));
    } catch {
      return [];
    }
  }

  private locateDocsSource(editionRoot: string, edition: string): { kind: "dir" | "zip"; path: string } | undefined {
    if (this.docsDirOverride && existsSync(this.docsDirOverride)) {
      const edSub = join(this.docsDirOverride, edition);
      return { kind: "dir", path: existsSync(edSub) ? realpathSync(edSub) : realpathSync(this.docsDirOverride) };
    }
    const extracted = join(editionRoot, "xbox", "documentation", "markdown");
    if (existsSync(extracted)) {
      return { kind: "dir", path: assertContainedPath(editionRoot, extracted) };
    }
    const zip = join(editionRoot, "xbox", "documentation", "GDKDocumentationMarkdown.zip");
    if (existsSync(zip)) {
      return { kind: "zip", path: assertContainedPath(editionRoot, zip) };
    }
    return undefined;
  }

  private async loadFilteredOfflineDocs(editionArg?: string): Promise<IndexedGdkDoc[]> {
    let edition = editionArg ?? this.pinnedEdition ?? "custom";
    let source: { kind: "dir" | "zip"; path: string } | undefined;

    if (this.docsDirOverride && existsSync(this.docsDirOverride)) {
      const edSub = editionArg ? join(this.docsDirOverride, editionArg) : undefined;
      const dirPath = edSub && existsSync(edSub) ? realpathSync(edSub) : realpathSync(this.docsDirOverride);
      source = { kind: "dir", path: dirPath };
    } else {
      const resolved = await this.resolve({ edition: editionArg });
      edition = resolved.edition;
      source = resolved.docsSource;
    }

    if (!source) {
      throw makeGdkError(
        "OFFLINE_DOCS_NOT_FOUND",
        `Offline GDK documentation not found for edition "${edition}".`,
        "Set XBOX_MCP_GDK_DOCS_DIR to your extracted GDKDocumentationMarkdown folder or verify GDKDocumentationMarkdown.zip exists.",
      );
    }

    const cacheKey = `${edition}:${source.kind}:${source.path}:${this.opts.confidentiality}`;
    const cached = this.docIndexCache.get(cacheKey);
    if (cached) return cached;

    const docs: IndexedGdkDoc[] = [];

    if (source.kind === "dir") {
      const canonicalRoot = realpathSync(source.path);
      const mdFiles = collectFilesBounded(canonicalRoot, [".md", ".mdx"], 5000);
      let aggregateBytes = 0;
      for (const file of mdFiles) {
        let canonicalFile: string;
        try {
          canonicalFile = assertContainedPath(canonicalRoot, file);
        } catch {
          continue;
        }
        let st;
        try {
          st = statSync(canonicalFile);
        } catch {
          continue;
        }
        if (st.size > MAX_DOC_FILE_BYTES) continue;
        if (aggregateBytes + st.size > MAX_DOC_DIR_TOTAL_BYTES) break;
        aggregateBytes += st.size;
        let content: string;
        try {
          content = readFileSync(canonicalFile, "utf8");
        } catch {
          continue;
        }
        // CRITICAL NDA GATE: parse permissioned-type BEFORE admitting title, id, or snippet!
        const tier = parseGdkPermissionedType(content);
        if (!isTierAllowed(tier, this.opts.confidentiality)) continue;

        const relId = relative(canonicalRoot, canonicalFile).split(sep).join("/");
        docs.push({
          id: relId,
          title: extractMarkdownTitle(content, basename(relId, ".md")),
          classification: tier!,
          edition,
          source: "dir",
          content,
        });
      }
    } else {
      const zipStat = statSync(source.path);
      if (zipStat.size > MAX_ZIP_COMPRESSED_BYTES) {
        throw makeGdkError(
          "OFFLINE_DOCS_ARCHIVE_TOO_LARGE",
          `Offline GDK archive exceeds ${MAX_ZIP_COMPRESSED_BYTES / (1024 * 1024)} MiB safety limit.`,
        );
      }
      const zipBytes = readFileSync(source.path);
      let totalBytes = 0;
      let entryCount = 0;
      const entries = unzipSync(new Uint8Array(zipBytes), {
        filter: (file) => {
          if (entryCount >= MAX_ZIP_ENTRIES) return false;
          if (!/\.(md|mdx)$/i.test(file.name)) return false;
          if (file.name.includes("..") || file.name.startsWith("/") || file.name.includes("\\")) return false;
          if (file.originalSize > MAX_DOC_FILE_BYTES) return false;
          if (totalBytes + file.originalSize > MAX_ZIP_DECOMPRESSED_BYTES) return false;
          totalBytes += file.originalSize;
          entryCount++;
          return true;
        },
      });
      const decoder = new TextDecoder("utf-8");
      for (const [entryName, data] of Object.entries(entries)) {
        const content = decoder.decode(data);
        // CRITICAL NDA GATE: strictly drop missing/private/secret before indexing!
        const tier = parseGdkPermissionedType(content);
        if (!isTierAllowed(tier, this.opts.confidentiality)) continue;
        docs.push({
          id: entryName,
          title: extractMarkdownTitle(content, basename(entryName, ".md")),
          classification: tier!,
          edition,
          source: "zip",
          content,
        });
      }
    }

    this.docIndexCache.set(cacheKey, docs);
    return docs;
  }
}

function findXbErrorInRoot(root: string): string | undefined {
  for (const rel of [join("bin", "xberror.exe"), join("bin", "xberror")]) {
    const full = join(root, rel);
    if (existsSync(full)) return full;
  }
  return undefined;
}

function assertContainedPath(canonicalRoot: string, targetPath: string): string {
  const rootReal = realpathSync(canonicalRoot);
  const resolvedTarget = existsSync(targetPath) ? realpathSync(targetPath) : resolve(targetPath);
  if (resolvedTarget !== rootReal && !resolvedTarget.startsWith(rootReal + sep)) {
    throw makeGdkError("PATH_ESCAPE_BLOCKED", `Refused path outside canonical GDK root: "${targetPath}".`);
  }
  return resolvedTarget;
}

function collectFilesBounded(rootDir: string, exts: string[], maxFiles: number): string[] {
  const out: string[] = [];
  const stack = [rootDir];
  const canonicalRoot = realpathSync(rootDir);

  while (stack.length > 0 && out.length < maxFiles) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (out.length >= maxFiles) break;
      const full = join(current, entry.name);
      if (entry.isSymbolicLink()) {
        // Verify symlink stays inside canonicalRoot
        try {
          const target = realpathSync(full);
          if (target !== canonicalRoot && !target.startsWith(canonicalRoot + sep)) continue;
        } catch {
          continue;
        }
      }
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (exts.some((ext) => entry.name.toLowerCase().endsWith(ext))) {
        out.push(full);
      }
    }
  }
  return out;
}

function extractSignature(lines: string[], startIdx: number): string {
  const collected: string[] = [];
  for (let i = startIdx; i < Math.min(lines.length, startIdx + 8); i++) {
    const l = (lines[i] ?? "").trim();
    collected.push(l);
    if (l.includes(";") || l.includes("{") || l.startsWith("#define")) break;
  }
  return collected.join(" ").replace(/\s+/g, " ").slice(0, 320);
}

function extractPrecedingDocComment(lines: string[], idx: number): string | undefined {
  const comments: string[] = [];
  for (let i = idx - 1; i >= Math.max(0, idx - 15); i--) {
    const trimmed = (lines[i] ?? "").trim();
    if (!trimmed) {
      if (comments.length > 0) break;
      continue;
    }
    if (trimmed.startsWith("///") || trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*") || trimmed.endsWith("*/")) {
      comments.unshift(trimmed.replace(/^(\/\/\/?|\/\*+|\*+\/?)/, "").replace(/\*+\/$/, "").trim());
    } else {
      break;
    }
  }
  const joined = comments.filter(Boolean).join(" ").trim();
  return joined ? joined.slice(0, 300) : undefined;
}

function extractMarkdownTitle(content: string, fallback: string): string {
  const fmTitle = content.match(/^title\s*:\s*["']?(.+?)["']?\s*$/m);
  if (fmTitle?.[1]) return fmTitle[1].trim();
  const h1 = content.match(/^#\s+(.+)$/m);
  if (h1?.[1]) return h1[1].trim();
  return fallback;
}

function buildSnippet(content: string, token?: string): string {
  const stripped = content.replace(/^---[\s\S]*?---\s*/, "").replace(/\s+/g, " ").trim();
  if (!token) return stripped.slice(0, 220);
  const idx = stripped.toLowerCase().indexOf(token.toLowerCase());
  if (idx < 0) return stripped.slice(0, 220);
  const start = Math.max(0, idx - 80);
  const end = Math.min(stripped.length, idx + 160);
  return `${start > 0 ? "…" : ""}${stripped.slice(start, end)}${end < stripped.length ? "…" : ""}`;
}

function parseXbErrorOutput(stdout: string, hex: string, decimal: number): HResultInfo | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  const combined = lines.join(" | ");
  const symbolMatch = combined.match(/\b([A-Z][A-Z0-9_]{3,})\b/);
  return {
    hex,
    decimal,
    name: symbolMatch?.[1] ?? "XBERROR_RESULT",
    facility: "xberror",
    message: combined.slice(0, 300),
    source: "xberror",
  };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function makeGdkError(code: string, message: string, hint?: string): XboxErrorEnvelope {
  return {
    source: "gdk",
    code,
    message,
    ...(hint ? { hint } : {}),
  };
}

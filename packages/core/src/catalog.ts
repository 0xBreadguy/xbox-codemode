import catalogIndexJson from "./generated/catalog-index.json" with { type: "json" };
import catalogSchemasJson from "./generated/catalog-schemas.json" with { type: "json" };
import type {
  CatalogIndex,
  CompactSchema,
  GdkSampleEntry,
  PlayFabOpEntry,
  ToolHit,
  XboxCliCommandEntry,
  XboxDocEntry,
} from "./types.js";

const INDEX = catalogIndexJson as unknown as CatalogIndex;
const SCHEMAS = catalogSchemasJson as unknown as Record<string, CompactSchema>;

export function getCatalogIndex(): CatalogIndex {
  return INDEX;
}

export function getCatalogSchemas(): Record<string, CompactSchema> {
  return SCHEMAS;
}

export class XboxCatalog {
  private readonly opById = new Map<string, PlayFabOpEntry>();
  private readonly opByPath = new Map<string, PlayFabOpEntry>();
  private readonly cliByName = new Map<string, XboxCliCommandEntry>();
  private readonly docByPath = new Map<string, XboxDocEntry>();
  private readonly sampleByName = new Map<string, GdkSampleEntry>();

  constructor(
    public readonly index: CatalogIndex = INDEX,
    public readonly schemas: Record<string, CompactSchema> = SCHEMAS,
  ) {
    for (const op of index.playfab) {
      this.opById.set(op.id.toLowerCase(), op);
      this.opByPath.set(op.path.toLowerCase(), op);
    }
    for (const c of index.cli) {
      this.cliByName.set(c.command.toLowerCase(), c);
    }
    for (const d of index.docs) {
      this.docByPath.set(d.path.toLowerCase(), d);
    }
    for (const s of index.samples) {
      this.sampleByName.set(s.name.toLowerCase(), s);
    }
  }

  getPlayFabOp(idOrPath: string): PlayFabOpEntry | undefined {
    const key = idOrPath.trim().toLowerCase();
    return this.opById.get(key) ?? this.opByPath.get(key.startsWith("/") ? key : `/${key}`);
  }

  listPlayFabServices(): Array<{ service: string; count: number; readCount: number; writeCount: number }> {
    const counts = new Map<string, { count: number; readCount: number; writeCount: number }>();
    for (const op of this.index.playfab) {
      const entry = counts.get(op.service) ?? { count: 0, readCount: 0, writeCount: 0 };
      entry.count++;
      if (op.effect === "read") entry.readCount++;
      else if (op.effect === "write") entry.writeCount++;
      counts.set(op.service, entry);
    }
    return [...counts.entries()]
      .map(([service, c]) => ({ service, ...c }))
      .sort((a, b) => b.count - a.count);
  }

  searchPlayFab(
    query: string,
    opts: { service?: string; effect?: "read" | "write" | "auth-token"; entraOnly?: boolean; limit?: number } = {},
  ): PlayFabOpEntry[] {
    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
    const tokens = tokenize(query);
    const serviceFilter = opts.service?.toLowerCase();

    const scored: Array<{ op: PlayFabOpEntry; score: number }> = [];
    for (const op of this.index.playfab) {
      if (serviceFilter && op.service.toLowerCase() !== serviceFilter) continue;
      if (opts.effect && op.effect !== opts.effect) continue;
      if (opts.entraOnly && !op.entra) continue;

      if (tokens.length === 0) {
        scored.push({ op, score: 1 });
        continue;
      }

      const score = scoreFields(tokens, [
        { text: op.op, weight: 6 },
        { text: op.id, weight: 5 },
        { text: op.path, weight: 4 },
        { text: op.service, weight: 3 },
        { text: op.tags.join(" "), weight: 2 },
        { text: op.summary, weight: 1.5 },
      ]);
      if (score > 0) scored.push({ op, score });
    }
    scored.sort((a, b) => b.score - a.score || a.op.id.localeCompare(b.op.id));
    return scored.slice(0, limit).map((s) => s.op);
  }

  searchDocs(query: string, opts: { section?: string; limit?: number } = {}): XboxDocEntry[] {
    const limit = Math.min(Math.max(opts.limit ?? 15, 1), 50);
    const tokens = tokenize(query);
    const secFilter = opts.section?.toLowerCase();

    const scored: Array<{ doc: XboxDocEntry; score: number }> = [];
    for (const doc of this.index.docs) {
      if (secFilter && doc.section.toLowerCase() !== secFilter) continue;
      if (tokens.length === 0) {
        scored.push({ doc, score: 1 });
        continue;
      }
      const score = scoreFields(tokens, [
        { text: doc.title, weight: 5 },
        { text: doc.path, weight: 3.5 },
        { text: doc.summary, weight: 2 },
      ]);
      if (score > 0) scored.push({ doc, score });
    }
    scored.sort((a, b) => b.score - a.score || a.doc.path.localeCompare(b.doc.path));
    return scored.slice(0, limit).map((s) => s.doc);
  }

  searchCli(query: string, limit = 15): XboxCliCommandEntry[] {
    const tokens = tokenize(query);
    if (tokens.length === 0) return this.index.cli.slice(0, limit);
    const scored: Array<{ c: XboxCliCommandEntry; score: number }> = [];
    for (const c of this.index.cli) {
      const score = scoreFields(tokens, [
        { text: c.command, weight: 6 },
        { text: c.readSubcommands.concat(c.writeSubcommands).join(" "), weight: 3 },
        { text: c.summary, weight: 2 },
      ]);
      if (score > 0) scored.push({ c, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((s) => s.c);
  }

  searchSamples(
    query: string,
    opts: { platform?: "pc" | "console"; category?: string; limit?: number } = {},
  ): GdkSampleEntry[] {
    const limit = Math.min(Math.max(opts.limit ?? 15, 1), 50);
    const tokens = tokenize(query);
    const catFilter = opts.category?.toLowerCase();
    const scored: Array<{ s: GdkSampleEntry; score: number }> = [];
    for (const s of this.index.samples) {
      if (opts.platform === "pc" && !s.pc) continue;
      if (opts.platform === "console" && !s.console) continue;
      if (catFilter && s.category.toLowerCase() !== catFilter) continue;
      if (tokens.length === 0) {
        scored.push({ s, score: 1 });
        continue;
      }
      const score = scoreFields(tokens, [
        { text: s.name, weight: 6 },
        { text: s.category, weight: 3 },
        { text: s.description, weight: 2 },
        { text: s.path, weight: 1.5 },
      ]);
      if (score > 0) scored.push({ s, score });
    }
    scored.sort((a, b) => b.score - a.score || a.s.name.localeCompare(b.s.name));
    return scored.slice(0, limit).map((x) => x.s);
  }

  find(
    query: string,
    opts: { in?: Array<"playfab" | "cli" | "docs" | "samples" | "publishing">; limit?: number } = {},
  ): ToolHit[] {
    const scopes = new Set(opts.in ?? ["playfab", "cli", "docs", "samples"]);
    const limit = Math.min(Math.max(opts.limit ?? 15, 1), 60);
    const hits: Array<{ hit: ToolHit; score: number }> = [];
    const tokens = tokenize(query);

    if (scopes.has("playfab")) {
      for (const op of this.searchPlayFab(query, { limit })) {
        const score = scoreFields(tokens, [
          { text: op.op, weight: 6 },
          { text: op.id, weight: 5 },
          { text: op.summary, weight: 1.5 },
        ]);
        hits.push({
          score: score || 1,
          hit: {
            id: op.id,
            kind: "playfab",
            title: `${op.id} (${op.path})`,
            summary: op.summary,
            call: `await playfab.request(${JSON.stringify(op.path)}, {})`,
            meta: { effect: op.effect, auth: op.auth, entra: op.entra, service: op.service },
          },
        });
      }
    }

    if (scopes.has("cli")) {
      for (const c of this.searchCli(query, Math.min(limit, 8))) {
        const score = scoreFields(tokens, [
          { text: c.command, weight: 6 },
          { text: c.summary, weight: 2 },
        ]);
        const sub = c.readSubcommands[0] ?? "";
        hits.push({
          score: score || 1,
          hit: {
            id: `cli:${c.command}`,
            kind: "cli",
            title: `xbox ${c.command}${c.experimental ? " (Experimental)" : ""}`,
            summary: c.summary,
            call: sub
              ? `await xbox.call(${JSON.stringify([c.command, ...sub.split(" ").filter(Boolean)])})`
              : `await xbox.call([${JSON.stringify(c.command)}])`,
            meta: { readSubcommands: c.readSubcommands, writeSubcommands: c.writeSubcommands, docPath: c.docPath },
          },
        });
      }
    }

    if (scopes.has("docs") || scopes.has("publishing")) {
      const section = scopes.has("publishing") && !scopes.has("docs") ? "publishing" : undefined;
      for (const d of this.searchDocs(query, { section, limit: Math.min(limit, 12) })) {
        const score = scoreFields(tokens, [
          { text: d.title, weight: 5 },
          { text: d.path, weight: 3.5 },
          { text: d.summary, weight: 2 },
        ]);
        hits.push({
          score: score || 1,
          hit: {
            id: `doc:${d.path}`,
            kind: "doc",
            title: d.title,
            summary: d.summary,
            call: `await docs.read(${JSON.stringify(d.path)})`,
            meta: { section: d.section, url: `https://docs.xbox.com${d.path}` },
          },
        });
      }
    }

    if (scopes.has("samples")) {
      for (const s of this.searchSamples(query, { limit: Math.min(limit, 8) })) {
        const score = scoreFields(tokens, [
          { text: s.name, weight: 6 },
          { text: s.category, weight: 3 },
          { text: s.description, weight: 2 },
        ]);
        hits.push({
          score: score || 1,
          hit: {
            id: `sample:${s.name}`,
            kind: "sample",
            title: `${s.name} [${s.category}]`,
            summary: s.description,
            meta: {
              pc: s.pc,
              console: s.console,
              path: s.path,
              githubUrl: `https://github.com/microsoft/Xbox-GDK-Samples/tree/main/${s.path}`,
            },
          },
        });
      }
    }

    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit).map((h) => h.hit);
  }

  /**
   * Cycle-safe lazy schema resolver. Expands `$ref`s up to `maxDepth`.
   */
  resolveSchema(name: string, maxDepth = 3): unknown {
    const root = this.schemas[name];
    if (!root) return null;
    const expand = (node: CompactSchema, depth: number, stack: Set<string>): unknown => {
      if (node.$) {
        if (stack.has(node.$)) return { $cycle: node.$ };
        if (depth >= maxDepth) return { $ref: node.$ };
        const target = this.schemas[node.$];
        if (!target) return { $ref: node.$ };
        const nextStack = new Set(stack);
        nextStack.add(node.$);
        return expand(target, depth + 1, nextStack);
      }
      const out: Record<string, unknown> = {};
      if (node.t) out.type = node.t;
      if (node.f) out.format = node.f;
      if (node.d) out.description = node.d;
      if (node.e) out.enum = node.e;
      if (node.r) out.required = node.r;
      if (node.p) {
        const props: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(node.p)) {
          props[k] = expand(v, depth + 1, stack);
        }
        out.properties = props;
      }
      if (node.i) out.items = expand(node.i, depth + 1, stack);
      if (node.a !== undefined) {
        out.additionalProperties = typeof node.a === "boolean" ? node.a : expand(node.a, depth + 1, stack);
      }
      return out;
    };
    return expand(root, 0, new Set([name]));
  }

  /**
   * Compact TypeScript description for a PlayFab op, CLI command, doc entry, or schema type.
   */
  describe(id: string, depth = 2): string {
    const trimmed = id.trim();
    if (trimmed.startsWith("cli:")) {
      const cmd = this.cliByName.get(trimmed.slice(4).toLowerCase());
      if (!cmd) return `Unknown CLI command: ${trimmed}`;
      return [
        `// xbox ${cmd.command}${cmd.experimental ? " (Experimental)" : ""}`,
        `// ${cmd.summary}`,
        `// Read subcommands: ${cmd.readSubcommands.join(", ") || "(none)"}`,
        `// Write subcommands: ${cmd.writeSubcommands.join(", ") || "(none)"}`,
        `// Docs: https://docs.xbox.com${cmd.docPath}`,
      ].join("\n");
    }
    if (trimmed.startsWith("doc:")) {
      const doc = this.docByPath.get(trimmed.slice(4).toLowerCase());
      if (!doc) return `Unknown doc path: ${trimmed}`;
      return `# ${doc.title}\nURL: https://docs.xbox.com${doc.path}\n${doc.summary}\n// Call await docs.read(${JSON.stringify(doc.path)}) for full markdown.`;
    }
    if (trimmed.startsWith("sample:")) {
      const sample = this.sampleByName.get(trimmed.slice(7).toLowerCase());
      if (!sample) return `Unknown sample: ${trimmed}`;
      return [
        `# ${sample.name} (${sample.category})`,
        `Platforms: ${[sample.pc ? "PC" : "", sample.console ? "Console" : ""].filter(Boolean).join(", ") || "Unspecified"}`,
        `GitHub: https://github.com/microsoft/Xbox-GDK-Samples/tree/main/${sample.path}`,
        sample.description,
      ].join("\n");
    }

    const op = this.getPlayFabOp(trimmed);
    if (op) {
      const reqTs = op.req ? this.renderTsType(op.req, depth) : "Record<string, never>";
      const resTs = op.res ? this.renderTsType(op.res, depth) : "Record<string, unknown>";
      return [
        `// ${op.id} — ${op.method} ${op.path}`,
        `// ${op.summary}`,
        `// Effect: ${op.effect} | Auth: ${op.auth.join(", ")} | Entra CLI: ${op.entra ? "yes" : "no"}`,
        `// Call: await playfab.request(${JSON.stringify(op.path)}, body)`,
        `type Request = ${reqTs};`,
        `type Response = ${resTs};`,
      ].join("\n");
    }

    if (this.schemas[trimmed]) {
      return `type ${trimmed} = ${this.renderTsType(trimmed, depth)};`;
    }

    return `Not found in catalog: "${id}". Try find(${JSON.stringify(id)}).`;
  }

  private renderTsType(schemaKey: string, maxDepth: number): string {
    const root = this.schemas[schemaKey];
    if (!root) return "unknown";

    const renderNode = (node: CompactSchema, depth: number, stack: Set<string>): string => {
      if (node.$) {
        if (stack.has(node.$) || depth >= maxDepth) return node.$;
        const target = this.schemas[node.$];
        if (!target) return node.$;
        const next = new Set(stack);
        next.add(node.$);
        return renderNode(target, depth + 1, next);
      }
      if (node.e && node.e.length > 0) {
        return node.e.slice(0, 12).map((v) => JSON.stringify(v)).join(" | ") + (node.e.length > 12 ? " | string" : "");
      }
      if (node.p) {
        const req = new Set(node.r ?? []);
        const entries = Object.entries(node.p).map(([k, v]) => {
          const opt = req.has(k) ? "" : "?";
          return `${k}${opt}: ${renderNode(v, depth + 1, stack)}`;
        });
        return `{ ${entries.join("; ")} }`;
      }
      if (node.t === "array") {
        return `${node.i ? renderNode(node.i, depth + 1, stack) : "unknown"}[]`;
      }
      if (node.a && typeof node.a === "object") {
        return `Record<string, ${renderNode(node.a, depth + 1, stack)}>`;
      }
      if (node.t === "integer" || node.t === "number") return "number";
      if (node.t === "boolean") return "boolean";
      if (node.t === "string") return "string";
      if (node.t === "object") return "Record<string, unknown>";
      return "unknown";
    };

    return renderNode(root, 0, new Set([schemaKey]));
  }
}

function tokenize(query: string): string[] {
  return query
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9_/-]+/)
    .filter((t) => t.length >= 2);
}

function scoreFields(tokens: string[], fields: Array<{ text: string; weight: number }>): number {
  let total = 0;
  for (const field of fields) {
    const lower = field.text.toLowerCase();
    const camelSplit = field.text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
    for (const tok of tokens) {
      if (lower === tok) total += field.weight * 4;
      else if (lower.startsWith(tok) || camelSplit.includes(` ${tok}`)) total += field.weight * 2;
      else if (lower.includes(tok)) total += field.weight;
    }
  }
  return total;
}

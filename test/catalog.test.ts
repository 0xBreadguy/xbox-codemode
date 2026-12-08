import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  lookupBuiltinHResult,
  normalizeHResult,
  parseGdkPermissionedType,
  redactSecrets,
  XboxCatalog,
} from "@xbox-codemode/core";
import { resolveCompiledAt } from "../packages/spec/src/compile.js";

const GEN_DIR = resolve(process.cwd(), "packages/core/src/generated");

describe("Compiled Xbox & PlayFab catalog", () => {
  const catalog = new XboxCatalog();

  it("contains all PlayFab ops, Xbox docs, CLI commands, and GDK samples within tight size budgets", () => {
    expect(catalog.index.playfab.length).toBeGreaterThanOrEqual(740);
    expect(catalog.index.docs.length).toBeGreaterThanOrEqual(700);
    expect(catalog.index.cli.length).toBeGreaterThanOrEqual(15);
    expect(catalog.index.samples.length).toBeGreaterThanOrEqual(100);

    const idxBytes = readFileSync(resolve(GEN_DIR, "catalog-index.json"));
    const schBytes = readFileSync(resolve(GEN_DIR, "catalog-schemas.json"));
    const rawTotal = idxBytes.byteLength + schBytes.byteLength;
    const gzTotal = gzipSync(idxBytes).byteLength + gzipSync(schBytes).byteLength;

    expect(rawTotal).toBeLessThan(1_800_000);
    expect(gzTotal).toBeLessThan(450_000);
  });

  it("has zero dangling schema refs and cycle-safe resolution for every PlayFab operation", () => {
    const schemas = catalog.schemas;
    for (const op of catalog.index.playfab) {
      if (op.req) {
        expect(schemas[op.req], `missing req schema ${op.req} for ${op.id}`).toBeDefined();
        expect(() => catalog.resolveSchema(op.req!, 3)).not.toThrow();
      }
      if (op.res) {
        expect(schemas[op.res], `missing res schema ${op.res} for ${op.id}`).toBeDefined();
        expect(() => catalog.resolveSchema(op.res!, 3)).not.toThrow();
      }
    }
  });

  it("classifies read, write, auth-token, and Entra CLI eligibility accurately", () => {
    const getTitle = catalog.getPlayFabOp("Admin.GetTitleData");
    expect(getTitle?.effect).toBe("read");
    expect(getTitle?.entra).toBe(true);

    const setTitle = catalog.getPlayFabOp("Admin.SetTitleData");
    expect(setTitle?.effect).toBe("write");
    expect(setTitle?.entra).toBe(true);

    const getToken = catalog.getPlayFabOp("Authentication.GetEntityToken");
    expect(getToken?.effect).toBe("auth-token");

    const clientLogin = catalog.getPlayFabOp("Client.LoginWithCustomID");
    expect(clientLogin?.effect).toBe("auth-token");
    expect(clientLogin?.entra).toBe(false);

    // Daybreak Blue regression guards: credential/SAS-returning & mutating ops never classified as read
    expect(catalog.getPlayFabOp("Multiplayer.GetAssetUploadUrl")?.effect).toBe("auth-token");
    expect(catalog.getPlayFabOp("Events.GetTelemetryKey")?.effect).toBe("auth-token");
    expect(catalog.getPlayFabOp("Admin.GetPlayerSharedSecrets")?.effect).toBe("auth-token");
    expect(catalog.getPlayFabOp("Admin.ExportPlayersInSegment")?.effect).toBe("write");
    expect(catalog.getPlayFabOp("Server.ExportPlayersInSegment")?.effect).toBe("write");
    expect(catalog.getPlayFabOp("Admin.ResolvePurchaseDispute")?.effect).toBe("write");

    // Secret redaction covers telemetry keys, upload URLs, SAS sigs, and fails closed past depth 12
    const redacted = redactSecrets({
      KeyValue: "live-telemetry-key",
      AssetUploadUrl: "https://storage.blob.core.windows.net/a?sp=rw&sig=SUPERSECRET",
      note: "https://example.test/x?sig=abc123&sv=2024",
    }) as Record<string, string>;
    expect(redacted.KeyValue).toBe("[REDACTED]");
    expect(redacted.AssetUploadUrl).toBe("[REDACTED]");
    expect(redacted.note).not.toContain("abc123");

    let deep: Record<string, unknown> = { secret: "should-not-leak" };
    for (let i = 0; i < 15; i++) deep = { nested: deep };
    expect(JSON.stringify(redactSecrets(deep))).not.toContain("should-not-leak");
    expect(JSON.stringify(redactSecrets(deep))).toContain("[REDACTED_DEPTH_LIMIT]");
  });

  it("finds and describes PlayFab ops, CLI commands, docs, and GDK samples", () => {
    const hits = catalog.find("GetTitleData", { in: ["playfab"], limit: 5 });
    expect(hits.some((h) => h.id === "Admin.GetTitleData")).toBe(true);
    expect(hits[0]?.call).toContain("playfab.request");

    const sig = catalog.describe("Admin.GetTitleData");
    expect(sig).toContain("POST /Admin/GetTitleData");
    expect(sig).toContain("type Request =");
    expect(sig).toContain("type Response =");

    const pubHits = catalog.find("certify", { in: ["publishing"], limit: 5 });
    expect(pubHits.length).toBeGreaterThan(0);
    expect(pubHits.every((h) => h.meta?.section === "publishing")).toBe(true);
  });

  it("normalizes and decodes public HRESULTs across hex and signed decimal", () => {
    expect(normalizeHResult("0x8015DC12")).toEqual({ hex: "0x8015DC12", decimal: -2146051054 });
    expect(normalizeHResult(-2146051054)).toEqual({ hex: "0x8015DC12", decimal: -2146051054 });

    const info = lookupBuiltinHResult("0x8015DC12");
    expect(info?.name).toBe("XO_E_NO_ACCESS_TO_SANDBOX");
    expect(info?.source).toBe("builtin");

    const unknown = lookupBuiltinHResult("0x89249999");
    expect(unknown?.source).toBe("unknown");
    expect(unknown?.facility).toBe("GDK");
  });

  it("parses GDK permissioned-type frontmatter strictly", () => {
    expect(parseGdkPermissionedType("---\ntitle: Foo\npermissioned-type: public\n---\nBody")).toBe("public");
    expect(parseGdkPermissionedType("---\npermissioned-type: private\n---\nBody")).toBe("private");
    expect(parseGdkPermissionedType("---\npermissioned-type: secret\n---\nBody")).toBe("secret");
    expect(parseGdkPermissionedType("---\ntitle: Missing\n---\nBody")).toBeNull();
    expect(
      parseGdkPermissionedType("---\npermissioned-type: public\npermissioned-type: secret\n---\nBody"),
    ).toBeNull();
  });

  it("preserves compiledAt when catalog content and commit are unchanged", () => {
    const existing = {
      version: "1.0.0",
      compiledAt: "2026-12-04T03:05:45.224Z",
      sources: {
        playfabCommit: "abc123",
        playfabSpecCount: 20,
        playfabOpCount: 763,
        docsCount: 717,
        cliCommandCount: 18,
        gdkSampleCount: 145,
        sha256: "deadbeef",
      },
    };
    const fresh = () => "2026-12-07T22:37:19.072Z";

    expect(resolveCompiledAt(existing, { version: "1.0.0", playfabCommit: "abc123", sha256: "deadbeef" }, fresh)).toBe(
      "2026-12-04T03:05:45.224Z",
    );
    expect(resolveCompiledAt(existing, { version: "1.0.0", playfabCommit: "abc123", sha256: "cafebabe" }, fresh)).toBe(
      "2026-12-07T22:37:19.072Z",
    );
    expect(resolveCompiledAt(existing, { version: "1.0.0", playfabCommit: "def456", sha256: "deadbeef" }, fresh)).toBe(
      "2026-12-07T22:37:19.072Z",
    );
    expect(resolveCompiledAt(null, { version: "1.0.0", playfabCommit: "abc123", sha256: "deadbeef" }, fresh)).toBe(
      "2026-12-07T22:37:19.072Z",
    );
  });
});

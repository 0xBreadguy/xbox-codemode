import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { strToU8, zipSync } from "fflate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { XboxCatalog } from "@xbox-codemode/core";
import {
  GdkLocalProvider,
  parseMicrosoftGameConfig,
  PlayFabHttpProvider,
  XboxCliProvider,
  XboxDocsProvider,
  type ExecFileRunner,
} from "@xbox-codemode/providers/node";
import { runProjectInit } from "../packages/cli/src/init.js";

const execFileAsync = promisify(execFile);

describe("Local GDK, Xbox CLI & PlayFab broker", () => {
  const catalog = new XboxCatalog();
  let fixtureRoot: string;
  let gameDkRoot: string;
  let fakeBinDir: string;
  let fakeXboxPath: string;
  let fakeXbErrorPath: string;
  let xboxExecRunner: ExecFileRunner | undefined;
  let xbErrorExecRunner: ExecFileRunner | undefined;

  beforeAll(() => {
    fixtureRoot = mkdtempSync(join(tmpdir(), "xbox-mcp-test-"));
    gameDkRoot = join(fixtureRoot, "gdk");
    fakeBinDir = join(fixtureRoot, "bin");
    mkdirSync(fakeBinDir, { recursive: true });

    // Create synthetic GDK editions 261000 and 251000
    const pcInc = join(gameDkRoot, "261000", "windows", "include");
    const xboxInc = join(gameDkRoot, "261000", "xbox", "include");
    const docDir = join(gameDkRoot, "261000", "xbox", "documentation");
    mkdirSync(pcInc, { recursive: true });
    mkdirSync(xboxInc, { recursive: true });
    mkdirSync(docDir, { recursive: true });
    mkdirSync(join(gameDkRoot, "251000", "windows", "include"), { recursive: true });
    writeFileSync(
      join(gameDkRoot, "251000", "windows", "include", "XUser.h"),
      [
        "#pragma once",
        "/// Legacy 251000 signature.",
        "STDAPI XUserAddAsync(XAsyncBlock* async);",
      ].join("\n"),
    );

    writeFileSync(
      join(pcInc, "XUser.h"),
      [
        "#pragma once",
        "#ifdef WINAPI_FAMILY_GAMES",
        "/// Adds an Xbox user asynchronously to the game session.",
        "STDAPI XUserAddAsync(XUserAddOptions options, XAsyncBlock* async);",
        "#endif",
      ].join("\n"),
    );

    writeFileSync(
      join(xboxInc, "XConsoleOnly.h"),
      [
        "#pragma once",
        "/// Scarlett-only console telemetry helper.",
        "STDAPI XConsoleOnlyTelemetryStart(uint32_t flags);",
      ].join("\n"),
    );

    // Build real GDKDocumentationMarkdown.zip with public, private, secret, missing, and traversal entries
    const zipData = zipSync({
      "guides/public-xuser.md": strToU8(
        "---\ntitle: Public XUser Guide\npermissioned-type: public\n---\n# Public XUser Guide\nCall XUserAddAsync on startup.",
      ),
      "guides/private-devkit.md": strToU8(
        "---\ntitle: Confidential DevKit Setup\npermissioned-type: private\n---\n# Confidential DevKit Setup\nTOP_PRIVATE_MARKER_123",
      ),
      "guides/secret-hardware.md": strToU8(
        "---\ntitle: Secret Hardware Spec\npermissioned-type: secret\n---\n# Secret Hardware Spec\nTOP_SECRET_MARKER_999",
      ),
      "guides/untagged.md": strToU8("---\ntitle: Missing Classification\n---\nUNTAGGED_MARKER"),
      "../escape.md": strToU8("---\ntitle: Escape\npermissioned-type: public\n---\nESCAPE_MARKER"),
    });
    writeFileSync(join(docDir, "GDKDocumentationMarkdown.zip"), zipData);

    // Fake `xberror` binary (cross-platform Linux/macOS/Windows)
    const xbErrorScript = join(fakeBinDir, "xberror.cjs");
    writeFileSync(
      xbErrorScript,
      `const code = process.argv[2] || "";
if (code.toUpperCase() === "0X8015DC12") {
  console.log("0x8015DC12: XO_E_NO_ACCESS_TO_SANDBOX - User lacks access to sandbox (from xberror)");
} else {
  process.exit(1);
}
`,
    );
    if (process.platform === "win32") {
      fakeXbErrorPath = xbErrorScript;
      xbErrorExecRunner = (_file, args, options) =>
        execFileAsync(process.execPath, [xbErrorScript, ...args], { ...options, shell: false });
    } else {
      fakeXbErrorPath = join(fakeBinDir, "xberror");
      writeFileSync(fakeXbErrorPath, `#!/bin/sh\nexec "${process.execPath}" "${xbErrorScript}" "$@"\n`);
      chmodSync(fakeXbErrorPath, 0o755);
    }

    // Fake `xbox` CLI binary (cross-platform Linux/macOS/Windows)
    const xboxScript = join(fakeBinDir, "xbox.cjs");
    writeFileSync(
      xboxScript,
      `const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--skill") {
  console.log("# Fake Xbox CLI Skill");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "status") {
  console.log(JSON.stringify({ signedIn: true, username: "dev@studio.test", token: "should-be-redacted" }));
  process.exit(0);
}
if (args[0] === "seller" && args[1] === "list") {
  console.log(JSON.stringify([{ sellerId: "S1", name: "Bread Studio" }]));
  process.exit(0);
}
if (args[0] === "playfab" && args[1] === "api") {
  const bodyIdx = args.indexOf("--body-file");
  const bodyText = bodyIdx >= 0 ? fs.readFileSync(args[bodyIdx + 1], "utf8") : "{}";
  console.log(JSON.stringify({ apiPath: args[2], receivedBody: JSON.parse(bodyText), Data: { Motd: "Hello Xbox" } }));
  process.exit(0);
}
console.error("Unsupported fake command: " + args.join(" "));
process.exit(2);
`,
    );
    if (process.platform === "win32") {
      fakeXboxPath = xboxScript;
      xboxExecRunner = (_file, args, options) =>
        execFileAsync(process.execPath, [xboxScript, ...args], { ...options, shell: false });
    } else {
      fakeXboxPath = join(fakeBinDir, "xbox");
      writeFileSync(fakeXboxPath, `#!/bin/sh\nexec "${process.execPath}" "${xboxScript}" "$@"\n`);
      chmodSync(fakeXboxPath, 0o755);
    }
  });

  afterAll(() => {
    rmSync(fixtureRoot, { recursive: true, force: true });
  });

  it("discovers pinned GDK editions and separates PC vs Xbox console headers", async () => {
    const gdk = new GdkLocalProvider({
      catalog,
      gameDkRoot,
      pinnedEdition: "261000",
      xberrorPath: fakeXbErrorPath,
      execRunner: xbErrorExecRunner,
      confidentiality: "public-only",
    });

    const eds = await gdk.editions();
    expect(eds.editions).toEqual(["261000", "251000"]);
    expect(eds.pinned).toBe("261000");

    const pcHits = await gdk.findHeaders({ symbol: "XUserAddAsync", platform: "pc" });
    expect(pcHits).toHaveLength(1);
    expect(pcHits[0]?.kind).toBe("declaration");
    expect(pcHits[0]?.file).toBe("XUser.h");
    expect(pcHits[0]?.docComment).toContain("Adds an Xbox user asynchronously");
    expect(pcHits[0]?.guards).toContain("#ifdef WINAPI_FAMILY_GAMES");

    const consoleOnPc = await gdk.findHeaders({ symbol: "XConsoleOnlyTelemetryStart", platform: "pc" });
    expect(consoleOnPc).toHaveLength(0);

    // GDKX console headers (xbox/include) MUST be blocked in public-only mode!
    await expect(gdk.findHeaders({ symbol: "XConsoleOnlyTelemetryStart", platform: "xbox" })).rejects.toMatchObject({
      code: "GDKX_CONFIDENTIAL_BLOCKED",
    });

    // Only accessible when private GDKX confidentiality is explicitly enabled
    const gdkPrivate = new GdkLocalProvider({
      catalog,
      gameDkRoot,
      pinnedEdition: "261000",
      xberrorPath: fakeXbErrorPath,
      execRunner: xbErrorExecRunner,
      confidentiality: "private-enabled",
    });
    const consoleOnXbox = await gdkPrivate.findHeaders({ symbol: "XConsoleOnlyTelemetryStart", platform: "xbox" });
    expect(consoleOnXbox).toHaveLength(1);
    expect(consoleOnXbox[0]?.file).toBe("XConsoleOnly.h");

    // Edition diffing across 251000 -> 261000
    const diff = await gdk.diffHeaders({ symbol: "XUserAddAsync", from: "251000", to: "261000", platform: "pc" });
    expect(diff.status).toBe("changed");
    expect(diff.fromDecls[0]?.signature).not.toContain("XUserAddOptions");
    expect(diff.toDecls[0]?.signature).toContain("XUserAddOptions");

    // PC vs Xbox console header parity check (requires private-enabled for xbox side)
    const parity = await gdkPrivate.headerParity({
      symbols: ["XUserAddAsync", "XConsoleOnlyTelemetryStart", "NonExistentApi"],
      edition: "261000",
    });
    expect(parity).toEqual([
      expect.objectContaining({ symbol: "XUserAddAsync", parity: "pc-only", pc: true, xbox: false }),
      expect.objectContaining({ symbol: "XConsoleOnlyTelemetryStart", parity: "xbox-only", pc: false, xbox: true }),
      expect.objectContaining({ symbol: "NonExistentApi", parity: "neither", pc: false, xbox: false }),
    ]);
  });

  it("strictly enforces GDKX NDA permissioned-type filtering on zip offline docs", async () => {
    const publicOnly = new GdkLocalProvider({
      catalog,
      gameDkRoot,
      pinnedEdition: "261000",
      confidentiality: "public-only",
    });

    const allPublic = await publicOnly.searchDocs({ query: "" });
    expect(allPublic.map((d) => d.id)).toEqual(["guides/public-xuser.md"]);
    expect(await publicOnly.searchDocs({ query: "TOP_PRIVATE_MARKER_123" })).toEqual([]);
    expect(await publicOnly.searchDocs({ query: "TOP_SECRET_MARKER_999" })).toEqual([]);
    expect(await publicOnly.searchDocs({ query: "UNTAGGED_MARKER" })).toEqual([]);
    expect(await publicOnly.searchDocs({ query: "ESCAPE_MARKER" })).toEqual([]);

    await expect(publicOnly.readDoc({ id: "guides/private-devkit.md" })).rejects.toMatchObject({
      code: "DOC_NOT_FOUND_OR_RESTRICTED",
    });

    const privateAllowed = new GdkLocalProvider({
      catalog,
      gameDkRoot,
      pinnedEdition: "261000",
      confidentiality: "private-enabled",
    });
    const privSearch = await privateAllowed.searchDocs({ query: "" });
    expect(privSearch.map((d) => d.id).sort()).toEqual(["guides/private-devkit.md", "guides/public-xuser.md"]);
    // secret and untagged still excluded!
    expect(await privateAllowed.searchDocs({ query: "TOP_SECRET_MARKER_999" })).toEqual([]);
  });

  it("uses xberror when present and falls back to built-in HRESULT table cleanly", async () => {
    const gdk = new GdkLocalProvider({
      catalog,
      gameDkRoot,
      pinnedEdition: "261000",
      xberrorPath: fakeXbErrorPath,
      execRunner: xbErrorExecRunner,
      confidentiality: "public-only",
    });

    const fromXbError = await gdk.hresult("0x8015DC12");
    expect(fromXbError.source).toBe("xberror");
    expect(fromXbError.name).toBe("XO_E_NO_ACCESS_TO_SANDBOX");

    const fromFallback = await gdk.hresult("0x89240100");
    expect(fromFallback.source).toBe("builtin");
    expect(fromFallback.name).toBe("E_GAMERUNTIME_NOT_INITIALIZED");

    const plan = await gdk.buildPlan({ solution: "MyGame.sln", configuration: "Release" });
    expect(plan.command).toContain("GamingDesktopVars.cmd");
    expect(plan.command).toContain("261000");
    expect(plan.command).toContain("msbuild");
  });

  it("wraps xbox CLI safely with read-only enforcement, --body-file, and secret redaction", async () => {
    const cli = new XboxCliProvider({
      catalog,
      allowWrites: false,
      binaryPath: fakeXboxPath,
      execRunner: xboxExecRunner,
    });

    const auth = (await cli.status()) as Record<string, unknown>;
    expect(auth.signedIn).toBe(true);
    expect(auth.token).toBe("[REDACTED]");

    const sellers = await cli.call(["seller", "list"]);
    expect(sellers).toEqual([{ sellerId: "S1", name: "Bread Studio" }]);

    // Mutating CLI command blocked in read-only mode
    await expect(cli.call(["playtest", "delete", "--id", "123"])).rejects.toMatchObject({
      source: "policy",
      code: "WRITE_BLOCKED",
    });

    // Interactive login blocked
    await expect(cli.call(["auth", "login"])).rejects.toMatchObject({
      source: "policy",
      code: "INTERACTIVE_CLI_BLOCKED",
    });

    // Reserved flags (local file smuggling / output redaction bypass) blocked
    await expect(cli.call(["playfab", "api", "/Admin/GetTitleData", "--output", "terminal"])).rejects.toMatchObject({
      source: "policy",
      code: "RESERVED_CLI_FLAG",
    });
    await expect(cli.call(["playfab", "api", "/Admin/GetTitleData", "--body-file", "/etc/passwd"])).rejects.toMatchObject({
      source: "policy",
      code: "RESERVED_CLI_FLAG",
    });
    await expect(cli.call(["seller", "list", "--output=terminal"])).rejects.toMatchObject({
      source: "policy",
      code: "RESERVED_CLI_FLAG",
    });

    // PlayFab Entra CLI delegation works for read ops
    const pfViaCli = new PlayFabHttpProvider({
      catalog,
      titleId: "ABC12",
      allowWrites: false,
      cliDelegator: cli,
    });
    const res = await pfViaCli.request({ path: "/Admin/GetTitleData", body: { Keys: ["Motd"] } });
    expect(res.transport).toBe("entra-cli");
    expect(res.data).toMatchObject({ apiPath: "/Admin/GetTitleData", Data: { Motd: "Hello Xbox" } });
  });

  it("enforces host-only auth, write blocking, token-op blocking, 429 retry, and pagination on PlayFab HTTP", async () => {
    const seenUrls: string[] = [];
    const seenHeaders: Array<Record<string, string>> = [];
    let attempt = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      seenUrls.push(url);
      seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;

      if (url.endsWith("/Admin/GetTitleData")) {
        if (attempt++ === 0) {
          return new Response(JSON.stringify({ retryAfterSeconds: 1, errorMessage: "Slow down" }), { status: 429 });
        }
        return new Response(JSON.stringify({ code: 200, data: { Data: { Version: "2" } } }), { status: 200 });
      }
      if (url.endsWith("/Admin/GetAllSegments")) {
        const token = body.ContinuationToken;
        if (!token) {
          return new Response(JSON.stringify({ data: { Segments: [{ Id: "1" }, { Id: "2" }], ContinuationToken: "page2" } }), { status: 200 });
        }
        return new Response(JSON.stringify({ data: { Segments: [{ Id: "3" }] } }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    };

    const pf = new PlayFabHttpProvider({
      catalog,
      titleId: "AB12C",
      secretKey: "super-secret-host-only",
      allowWrites: false,
      fetchImpl: mockFetch,
    });

    // Token-minting endpoint ALWAYS blocked
    await expect(pf.request({ path: "/Authentication/GetEntityToken" })).rejects.toMatchObject({
      code: "BLOCKED_CREDENTIAL_OP",
    });

    // Write endpoint blocked in read-only mode
    await expect(pf.request({ path: "/Admin/SetTitleData", body: { Key: "a", Value: "b" } })).rejects.toMatchObject({
      code: "WRITE_BLOCKED",
    });

    // Read op succeeds after single 429 retry with host-injected X-SecretKey
    const readRes = await pf.request({ path: "/Admin/GetTitleData", body: { Keys: ["Version"] } });
    expect(readRes.data).toEqual({ Data: { Version: "2" } });
    expect(seenUrls[0]).toBe("https://ab12c.playfabapi.com/Admin/GetTitleData");
    expect(seenHeaders[0]?.["X-SecretKey"]).toBe("super-secret-host-only");

    // Pagination helper combines pages cleanly
    const paged = await pf.paginate({ path: "/Admin/GetAllSegments", maxPages: 5 });
    expect(paged.items).toEqual([{ Id: "1" }, { Id: "2" }, { Id: "3" }]);
    expect(paged.pagesFetched).toBe(2);
    expect(paged.more).toBe(false);

    // Mid-page truncation explicitly sets more: true and preserves cursor
    const cut = await pf.paginate({ path: "/Admin/GetAllSegments", maxPages: 5, maxItems: 1 });
    expect(cut.items).toEqual([{ Id: "1" }]);
    expect(cut.more).toBe(true);
    expect(cut.truncatedInPage).toBe(true);
    expect(cut.omittedFromLastPage).toBe(1);
  });

  it("auto-exchanges SecretKey for Title EntityToken host-side and blocks SessionTicket-only Client ops", async () => {
    let tokenExchanges = 0;
    let entityCalls = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;

      if (url.endsWith("/Authentication/GetEntityToken")) {
        expect(headers["X-SecretKey"]).toBe("host-secret-only");
        tokenExchanges++;
        return new Response(
          JSON.stringify({ code: 200, data: { EntityToken: `exchanged-token-${tokenExchanges}` } }),
          { status: 200 },
        );
      }

      if (url.endsWith("/MultiplayerServer/ListBuildSummariesV2")) {
        entityCalls++;
        if (entityCalls === 1) {
          expect(headers["X-EntityToken"]).toBe("exchanged-token-1");
          // Simulate expired token -> should refresh once and succeed
          return new Response(JSON.stringify({ errorMessage: "Expired token" }), { status: 401 });
        }
        expect(headers["X-EntityToken"]).toBe("exchanged-token-2");
        expect(headers["X-SecretKey"]).toBeUndefined();
        return new Response(JSON.stringify({ code: 200, data: { BuildSummaries: [{ BuildId: "b1" }] } }), {
          status: 200,
        });
      }

      return new Response("Not Found", { status: 404 });
    };

    const pf = new PlayFabHttpProvider({
      catalog,
      titleId: "AB12C",
      secretKey: "host-secret-only",
      allowWrites: false,
      fetchImpl: mockFetch,
    });

    // SessionTicket-only client endpoint fails pre-flight with clear hint
    await expect(pf.request({ path: "/Client/GetAccountInfo" })).rejects.toMatchObject({
      source: "playfab",
      code: "CLIENT_SESSION_TICKET_REQUIRED",
    });

    // Entity-only MultiplayerServer endpoint auto-exchanges SecretKey -> EntityToken and retries 401 once
    const res = await pf.request({ path: "/MultiplayerServer/ListBuildSummariesV2" });
    expect(res.transport).toBe("direct-entity");
    expect(res.data).toEqual({ BuildSummaries: [{ BuildId: "b1" }] });
    expect(tokenExchanges).toBe(2);
    expect(entityCalls).toBe(2);
  });

  it("parses and validates MicrosoftGame.config and bootstraps a project via init", async () => {
    const projectDir = join(fixtureRoot, "sample-game");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, "SampleGame.sln"), "Microsoft Visual Studio Solution File");
    writeFileSync(
      join(projectDir, "MicrosoftGame.config"),
      `<?xml version="1.0" encoding="utf-8"?>
<Game configVersion="1">
  <Identity Name="Bread.SampleGame" Publisher="CN=Bread" Version="1.0.0.0" />
  <TitleId>75B12345</TitleId>
  <ShellVisuals DefaultDisplayName="Sample Game" />
  <ExecutableList>
    <Executable Name="SampleGame.exe" TargetDeviceFamily="PC" />
  </ExecutableList>
</Game>`,
    );

    const gdk = new GdkLocalProvider({
      catalog,
      gameDkRoot,
      pinnedEdition: "261000",
      workspaceRoot: projectDir,
      confidentiality: "public-only",
    });

    const report = await gdk.gameConfig();
    expect(report.titleId).toBe("75B12345");
    expect(report.displayName).toBe("Sample Game");
    expect(report.executables).toEqual([{ name: "SampleGame.exe", targetDeviceFamily: "PC" }]);
    // Missing MSAAppId when TitleId is set should flag E_GAMEUSER_NO_MSAAPPID (0x89245115)
    expect(report.issues.some((i) => i.code === "MISSING_MSA_APP_ID" && i.hresult === "0x89245115")).toBe(true);

    // Path traversal outside workspace root is blocked
    await expect(gdk.gameConfig({ path: "../gdk/261000/windows/include/XUser.h" })).rejects.toMatchObject({
      code: "PATH_ESCAPE_BLOCKED",
    });

    // Auto-discovered symlink pointing outside workspace root is also blocked
    const symlinkRepo = join(fixtureRoot, "symlink-game");
    mkdirSync(symlinkRepo, { recursive: true });
    if (process.platform !== "win32") {
      symlinkSync(join(projectDir, "MicrosoftGame.config"), join(symlinkRepo, "MicrosoftGame.config"));
      const symlinkGdk = new GdkLocalProvider({
        catalog,
        gameDkRoot,
        pinnedEdition: "261000",
        workspaceRoot: symlinkRepo,
        confidentiality: "public-only",
      });
      await expect(symlinkGdk.gameConfig()).rejects.toMatchObject({
        code: "PATH_ESCAPE_BLOCKED",
      });
    }

    // Docs provider rejects cross-host prefix-spoofing redirect BEFORE following it
    const docsWithEvilRedirect = new XboxDocsProvider({
      catalog,
      liveProxy: true,
      fetchImpl: async () =>
        new Response(null, {
          status: 302,
          headers: { Location: "https://docs.xbox.com.attacker.example/steal" },
        }),
    });
    await expect(docsWithEvilRedirect.read("/index")).rejects.toMatchObject({
      source: "docs",
      code: "UNTRUSTED_REDIRECT",
    });

    // Clean XML with single-quoted attributes & valid 4-part version / 12-char StoreId / GUID SCID
    const cleanReport = parseMicrosoftGameConfig(
      `<Game><Identity Name='A' Publisher='CN=B' Version='1.0.0.0' /><TitleId>75B12345</TitleId><MSAAppId>0000000040123456</MSAAppId><StoreId>9NBLGGH4NNS1</StoreId><SCID>00000000-0000-0000-0000-000075b12345</SCID><ExecutableList><Executable Name='Game.exe' /></ExecutableList></Game>`,
      "MicrosoftGame.config",
    );
    expect(cleanReport.issues).toEqual([]);

    // Project init dry-run then write then skip existing, plus Unreal + Claude .mcp.json detection
    const dry = await runProjectInit({ cwd: projectDir, client: "vscode", dryRun: true, gdk });
    expect(dry.edition).toBe("261000");
    expect(dry.engine).toBe("cpp");
    expect(dry.solution).toBe("SampleGame.sln");
    expect(dry.titleId).toBe("75B12345");
    expect(dry.actions.every((a) => a.status === "would-write")).toBe(true);

    const written = await runProjectInit({ cwd: projectDir, client: "vscode", gdk });
    expect(written.actions.every((a) => a.status === "written")).toBe(true);

    const skipped = await runProjectInit({ cwd: projectDir, client: "vscode", gdk });
    expect(skipped.actions.every((a) => a.status === "skipped-exists")).toBe(true);

    const unrealDir = join(fixtureRoot, "unreal-game");
    mkdirSync(unrealDir, { recursive: true });
    writeFileSync(join(unrealDir, "MyUE5Game.uproject"), "{}");
    const ueInit = await runProjectInit({ cwd: unrealDir, client: "claude", dryRun: true, gdk });
    expect(ueInit.engine).toBe("unreal");
    expect(ueInit.actions.map((a) => a.file)).toEqual(["AGENTS.md", ".mcp.json"]);
    expect(ueInit.actions[0]?.content).toContain("RunUAT.bat BuildCookRun");
  });
});

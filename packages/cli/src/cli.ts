import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  createXboxMcpServer,
  XboxCatalog,
  type EnvSummary,
} from "@xbox-codemode/core";
import {
  GdkLocalProvider,
  PlayFabHttpProvider,
  XboxCliProvider,
  XboxDocsProvider,
} from "@xbox-codemode/providers/node";
import { QuickJsExecutor } from "@xbox-codemode/sandbox-quickjs";
import { runProjectInit } from "./init.js";

const VERSION = "0.1.0";

function envFlag(primary: string, legacy: string): string | undefined {
  return process.env[primary] ?? process.env[legacy];
}

function parseConfidentiality(): EnvSummary["confidentiality"] {
  const raw = (envFlag("XBOX_CODEMODE_ALLOW_CONFIDENTIAL", "XBOX_MCP_ALLOW_CONFIDENTIAL") ?? "")
    .trim()
    .toLowerCase();
  if (raw === "all" || raw === "secret") return "all-enabled";
  if (raw === "1" || raw === "true" || raw === "private") return "private-enabled";
  return "public-only";
}

function parseAllowWrites(): boolean {
  const raw = (envFlag("XBOX_CODEMODE_ALLOW_WRITES", "XBOX_MCP_ALLOW_WRITES") ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function parseMaxTokens(): number {
  const raw = Number(envFlag("XBOX_CODEMODE_MAX_TOKENS", "XBOX_MCP_MAX_TOKENS") ?? 6000);
  return Number.isFinite(raw) && raw >= 500 ? Math.min(raw, 50_000) : 6000;
}

function buildLocalRuntime() {
  const catalog = new XboxCatalog();
  const allowWrites = parseAllowWrites();
  const confidentiality = parseConfidentiality();
  const maxTokens = parseMaxTokens();

  const cli = new XboxCliProvider({ catalog, allowWrites });
  const playfab = new PlayFabHttpProvider({
    catalog,
    titleId: process.env.PLAYFAB_TITLE_ID ?? process.env.XBOX_PLAYFAB_TITLE_ID,
    secretKey: process.env.PLAYFAB_SECRET_KEY,
    entityToken: process.env.PLAYFAB_ENTITY_TOKEN,
    allowWrites,
    cliDelegator: cli,
  });
  const docs = new XboxDocsProvider({
    catalog,
    liveProxy: envFlag("XBOX_CODEMODE_OFFLINE_DOCS_ONLY", "XBOX_MCP_OFFLINE_DOCS_ONLY") !== "1",
  });
  const gdk = new GdkLocalProvider({
    catalog,
    confidentiality,
    defaultPlatform:
      envFlag("XBOX_CODEMODE_GDK_PLATFORM", "XBOX_MCP_GDK_PLATFORM") === "xbox" ? "xbox" : "pc",
  });

  const executor = new QuickJsExecutor();
  const { server, getEnvSummary } = createXboxMcpServer({
    providers: {
      mode: "local",
      allowWrites,
      confidentiality,
      maxTokens,
      playfab,
      docs,
      cli,
      gdk,
    },
    executor,
    catalog,
    version: VERSION,
  });

  return { server, getEnvSummary, cli, gdk, catalog };
}

async function runStdio(): Promise<void> {
  const { server } = buildLocalRuntime();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

async function runDoctor(): Promise<void> {
  const { getEnvSummary, cli, gdk } = buildLocalRuntime();
  const env = getEnvSummary();
  const editions = await gdk.editions();

  let cliAuth: unknown = null;
  if (cli.isAvailable()) {
    try {
      cliAuth = await cli.status();
    } catch (err) {
      cliAuth = { error: err };
    }
  }

  let gameConfigSummary = "none found in current directory";
  try {
    const gc = await gdk.gameConfig();
    gameConfigSummary = `${gc.path} (TitleId=${gc.titleId ?? "unset"}, issues=${gc.issues.length})`;
  } catch {
    // not in a GDK project dir
  }

  const lines = [
    `xbox-codemode v${VERSION} — doctor`,
    `Node:            ${process.version} (${process.platform}/${process.arch})`,
    `Mode:            ${env.mode}`,
    `Write policy:    ${env.allowWrites ? "WRITES ENABLED (XBOX_CODEMODE_ALLOW_WRITES=1)" : "read-only (default; set XBOX_CODEMODE_ALLOW_WRITES=1 to opt in)"}`,
    `GDK NDA policy:  ${env.confidentiality} (default: permissioned-type: public only)`,
    `Catalog:         ${env.catalog.playfabOpCount} PlayFab ops (${env.catalog.playfabSpecCount} specs), ${env.catalog.docsCount} Xbox docs, ${env.catalog.cliCommandCount} CLI cmds, ${env.catalog.gdkSampleCount} GDK samples`,
    `PlayFab:         ${env.playfab.available ? `ready via ${env.playfab.transport}` : "not configured"}${env.playfab.titleId ? ` (titleId=${env.playfab.titleId})` : ""}${env.playfab.reason ? ` — ${env.playfab.reason}` : ""}`,
    `Xbox CLI:        ${env.cli.available ? `found at ${env.cli.binary}` : env.cli.reason}`,
    ...(cliAuth ? [`Xbox CLI auth:   ${JSON.stringify(cliAuth)}`] : []),
    `Local GDK:       ${env.gdk.available ? `root=${env.gdk.root ?? "(docs-dir only)"} editions=[${editions.editions.join(", ")}] pinned=${editions.pinned ?? "(none)"}` : env.gdk.reason}`,
    `Game config:     ${gameConfigSummary}`,
    `Docs proxy:      ${env.docs.indexedPages} bundled pages + live docs.xbox.com proxy=${env.docs.liveProxy}`,
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

function runSetup(clientArg?: string): void {
  const client = (clientArg ?? "").toLowerCase();
  const snippets: Record<string, string> = {
    claude: [
      "# Claude Code (stdio)",
      "claude mcp add xbox-codemode -- npx -y xbox-codemode",
      "",
      "# Optional env vars (add -e KEY=VALUE before --):",
      "#   -e PLAYFAB_TITLE_ID=ABC12",
      "#   -e PLAYFAB_SECRET_KEY=...",
      "#   -e XBOX_CODEMODE_GDK_EDITION=261000",
      "#   -e XBOX_CODEMODE_ALLOW_WRITES=1",
    ].join("\n"),
    cursor: [
      "// .cursor/mcp.json",
      JSON.stringify(
        {
          mcpServers: {
            "xbox-codemode": {
              command: "npx",
              args: ["-y", "xbox-codemode"],
              env: {
                PLAYFAB_TITLE_ID: "YOUR_TITLE_ID",
                XBOX_CODEMODE_GDK_EDITION: "261000",
              },
            },
          },
        },
        null,
        2,
      ),
    ].join("\n"),
    vscode: [
      "// .vscode/mcp.json",
      JSON.stringify(
        {
          servers: {
            "xbox-codemode": {
              type: "stdio",
              command: "npx",
              args: ["-y", "xbox-codemode"],
              env: {
                PLAYFAB_TITLE_ID: "YOUR_TITLE_ID",
                XBOX_CODEMODE_GDK_EDITION: "261000",
              },
            },
          },
        },
        null,
        2,
      ),
    ].join("\n"),
    codex: [
      "# ~/.codex/config.toml",
      "[mcp_servers.xbox_codemode]",
      'command = "npx"',
      'args = ["-y", "xbox-codemode"]',
      "",
      "[mcp_servers.xbox_codemode.env]",
      'PLAYFAB_TITLE_ID = "YOUR_TITLE_ID"',
      'XBOX_CODEMODE_GDK_EDITION = "261000"',
    ].join("\n"),
  };

  if (client && snippets[client]) {
    process.stdout.write(`${snippets[client]}\n`);
    return;
  }

  process.stdout.write(
    [
      "Usage: xbox-codemode setup --client <claude|cursor|vscode|codex>",
      "",
      ...Object.values(snippets).flatMap((s) => [s, ""]),
    ].join("\n"),
  );
}

async function handleInit(args: string[]): Promise<void> {
  const { gdk } = buildLocalRuntime();
  const flagVal = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const clientRaw = flagVal("--client");
  const client =
    clientRaw === "vscode" || clientRaw === "cursor" || clientRaw === "claude" || clientRaw === "codex"
      ? clientRaw
      : "vscode";
  const platformRaw = flagVal("--platform");
  const platform =
    platformRaw === "pc" || platformRaw === "xbox" || platformRaw === "both" ? platformRaw : "both";

  const res = await runProjectInit({
    edition: flagVal("--edition"),
    platform,
    client,
    dryRun: args.includes("--dry-run"),
    force: args.includes("--force"),
    gdk,
  });

  const lines = [
    `xbox-codemode init (edition=${res.edition}${res.solution ? `, sln=${res.solution}` : ""}${res.gameConfigPath ? `, config=${res.gameConfigPath}` : ""})`,
    ...res.actions.map((a) => `  [${a.status}] ${a.file}`),
    ...res.notes.map((n) => `\n${n}`),
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printHelp(): void {
  process.stdout.write(
    [
      `xbox-codemode v${VERSION} — Code Mode MCP server for Xbox, PlayFab, Xbox CLI, and GDK`,
      "",
      "Commands:",
      "  xbox-codemode                              Start local stdio MCP server (default)",
      "  xbox-codemode doctor                       Check PlayFab, Xbox CLI, auth, local GDK, and MicrosoftGame.config",
      "  xbox-codemode init [options]               Bootstrap AGENTS.md + editor MCP config for a GDK project",
      "                                             (--client vscode|cursor|claude|codex --edition 261000 --dry-run --force)",
      "  xbox-codemode setup --client <name>        Print config snippet for claude, cursor, vscode, or codex",
      "  xbox-codemode --version                    Print version",
      "  xbox-codemode --help                       Show this help",
      "",
      "Environment variables:",
      "  PLAYFAB_TITLE_ID                           Default PlayFab TitleId",
      "  PLAYFAB_SECRET_KEY                         PlayFab Title Secret Key (host-only, never exposed to guest JS)",
      "  PLAYFAB_ENTITY_TOKEN                       PlayFab Title Entity Token (host-only)",
      "  XBOX_CODEMODE_ALLOW_WRITES=1               Opt in to mutating PlayFab / xbox CLI calls (default: read-only)",
      "  XBOX_CODEMODE_GDK_EDITION=261000           Pin GDK edition under %GameDK%",
      "  XBOX_CODEMODE_GAMEDK_ROOT                  Override %GameDK% root directory",
      "  XBOX_CODEMODE_GDK_DOCS_DIR                 Override extracted offline GDK Markdown docs directory",
      "  XBOX_CODEMODE_GDK_SAMPLES_DIR              Optional local Xbox-GDK-Samples checkout path",
      "  XBOX_CODEMODE_ALLOW_CONFIDENTIAL=private   Opt in to permissioned-type: private GDKX docs (default: public only)",
      "  XBOX_CODEMODE_CLI_PATH                     Override path to `xbox` CLI binary",
      "  XBOX_CODEMODE_MAX_TOKENS=6000              Output truncation cap before spilling to results.get(id)",
    ].join("\n") + "\n",
  );
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === "stdio") {
    await runStdio();
    return;
  }
  if (cmd === "doctor") {
    await runDoctor();
    return;
  }
  if (cmd === "init") {
    await handleInit(args.slice(1));
    return;
  }
  if (cmd === "setup") {
    const idx = args.indexOf("--client");
    const client = idx >= 0 ? args[idx + 1] : args[1];
    runSetup(client);
    return;
  }
  if (cmd === "--version" || cmd === "-v") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (cmd === "--help" || cmd === "-h") {
    printHelp();
    return;
  }
  process.stderr.write(`Unknown command: ${cmd}\nRun "xbox-codemode --help" for usage.\n`);
  process.exit(1);
}

main().catch((err) => {
  process.stderr.write(
    `xbox-codemode fatal error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  process.exit(1);
});

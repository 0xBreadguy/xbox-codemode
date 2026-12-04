import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import {
  findGameConfigInDir,
  parseMicrosoftGameConfig,
  type GdkLocalProvider,
} from "@xbox-codemode/providers/node";

export interface InitOptions {
  cwd?: string;
  edition?: string;
  platform?: "pc" | "xbox" | "both";
  client?: "vscode" | "cursor" | "claude" | "codex";
  dryRun?: boolean;
  force?: boolean;
  gdk: GdkLocalProvider;
}

export interface InitAction {
  file: string;
  status: "written" | "skipped-exists" | "would-write";
  content: string;
}

export interface InitResult {
  edition: string;
  detectedEditions: string[];
  solution?: string;
  gameConfigPath?: string;
  titleId?: string;
  actions: InitAction[];
  notes: string[];
}

export async function runProjectInit(opts: InitOptions): Promise<InitResult> {
  const cwd = opts.cwd ?? process.cwd();
  const eds = await opts.gdk.editions();
  const edition = opts.edition ?? eds.pinned ?? eds.editions[0] ?? "261000";
  const solutionAbs = findFirstSln(cwd, 2);
  const solution = solutionAbs ? relative(cwd, solutionAbs).split(sep).join("/") : undefined;

  const gameConfigAbs = findGameConfigInDir(cwd, 3);
  const gameConfigPath = gameConfigAbs ? relative(cwd, gameConfigAbs).split(sep).join("/") : undefined;
  let titleId: string | undefined;
  if (gameConfigAbs) {
    try {
      const report = parseMicrosoftGameConfig(readFileSync(gameConfigAbs, "utf8"), gameConfigAbs);
      titleId = report.titleId;
    } catch {
      // ignore malformed XML during init
    }
  }

  const targetPlatforms =
    opts.platform === "xbox"
      ? "Gaming.Xbox.Scarlett.x64"
      : opts.platform === "pc"
        ? "Gaming.Desktop.x64"
        : "Gaming.Desktop.x64, Gaming.Xbox.Scarlett.x64";

  const slnArg = solution ?? "<YourGame.sln>";
  const agentsMd = [
    "# Xbox & GDK Project Instructions",
    "",
    `- **GDK Edition:** \`${edition}\`${eds.editions.length > 0 ? ` (detected on machine: ${eds.editions.join(", ")})` : " (update to match your installed edition under `%GameDK%`)"}`,
    `- **Target Platforms:** \`${targetPlatforms}\``,
    ...(gameConfigPath
      ? [`- **Game Config:** \`${gameConfigPath}\`${titleId ? ` (TitleId: \`${titleId}\`)` : ""}`]
      : []),
    "",
    "## Using `xbox-codemode` (MCP)",
    "",
    "This project uses `xbox-codemode` (2 tools: `search` and `execute`) for low-token Xbox, PlayFab, Xbox CLI, and GDK lookup:",
    "",
    "- **Verify every GDK API against this pinned edition before using it:**",
    `  Call \`search\` with \`gdk.headers.find({ symbol: "...", edition: "${edition}", platform: "pc" | "xbox" })\`. Do not use APIs missing from the target platform's headers.`,
    "- **Search PlayFab (763 REST APIs), Xbox docs, CLI commands, and GDK samples in one call:**",
    '  Use `find(query)` and `describe(id)` inside `search` rather than guessing payloads or flags.',
    "- **Decode HRESULTs & validate `MicrosoftGame.config`:**",
    "  Use `gdk.hresult(code)` and `gdk.gameConfig()` inside `search`.",
    "- **Build command:**",
    "  ```cmd",
    `  cmd /c ""%GameDK%Command Prompts\\GamingDesktopVars.cmd" GamingDesktopVS2026 ${edition} && msbuild "${slnArg}" /p:Configuration=Debug /p:Platform=Gaming.Desktop.x64"`,
    "  ```",
    "  (Use `GamingDesktopVS2022` for Visual Studio 2022. Run the env script and `msbuild` in the same `cmd` process.)",
    "",
    "## Safety & Review Rules",
    "",
    "- **NDA / GDKX hygiene:** Never copy confidential (`private` or `secret`) GDKX headers or offline docs into public repositories or unapproved AI tools.",
    "- **Before handing back a change:** Review your diff for `HRESULT` checks, `XAsync` completion/cancellation, handle/resource cleanup, and platform header availability. Run the build and relevant tests and report exact commands and results.",
    "",
  ].join("\n");

  const actions: InitAction[] = [];
  const notes: string[] = [];

  actions.push(writeOrPlanFile(join(cwd, "AGENTS.md"), "AGENTS.md", agentsMd, opts));

  const envBlock: Record<string, string> = {
    XBOX_CODEMODE_GDK_EDITION: edition,
    ...(process.env.PLAYFAB_TITLE_ID ? { PLAYFAB_TITLE_ID: process.env.PLAYFAB_TITLE_ID } : {}),
  };

  const client = opts.client ?? "vscode";
  if (client === "vscode") {
    const vscodeJson = JSON.stringify(
      {
        servers: {
          "xbox-codemode": {
            type: "stdio",
            command: "npx",
            args: ["-y", "xbox-codemode"],
            env: envBlock,
          },
        },
      },
      null,
      2,
    ) + "\n";
    actions.push(writeOrPlanFile(join(cwd, ".vscode", "mcp.json"), ".vscode/mcp.json", vscodeJson, opts));
  } else if (client === "cursor") {
    const cursorJson = JSON.stringify(
      {
        mcpServers: {
          "xbox-codemode": {
            command: "npx",
            args: ["-y", "xbox-codemode"],
            env: envBlock,
          },
        },
      },
      null,
      2,
    ) + "\n";
    actions.push(writeOrPlanFile(join(cwd, ".cursor", "mcp.json"), ".cursor/mcp.json", cursorJson, opts));
  } else if (client === "claude") {
    notes.push(`Run: claude mcp add xbox-codemode -e XBOX_CODEMODE_GDK_EDITION=${edition} -- npx -y xbox-codemode`);
  } else if (client === "codex") {
    notes.push(
      `Add to ~/.codex/config.toml:\n[mcp_servers.xbox_codemode]\ncommand = "npx"\nargs = ["-y", "xbox-codemode"]\n\n[mcp_servers.xbox_codemode.env]\nXBOX_CODEMODE_GDK_EDITION = "${edition}"`,
    );
  }

  return {
    edition,
    detectedEditions: eds.editions,
    ...(solution ? { solution } : {}),
    ...(gameConfigPath ? { gameConfigPath } : {}),
    ...(titleId ? { titleId } : {}),
    actions,
    notes,
  };
}

function writeOrPlanFile(
  absPath: string,
  relLabel: string,
  content: string,
  opts: { dryRun?: boolean; force?: boolean },
): InitAction {
  const exists = existsSync(absPath);
  if (exists && !opts.force) {
    return { file: relLabel, status: "skipped-exists", content };
  }
  if (opts.dryRun) {
    return { file: relLabel, status: "would-write", content };
  }
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, content, "utf8");
  return { file: relLabel, status: "written", content };
}

function findFirstSln(dir: string, maxDepth: number): string | undefined {
  if (maxDepth < 0) return undefined;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const e of entries) {
    if (e.isFile() && e.name.toLowerCase().endsWith(".sln")) {
      return join(dir, e.name);
    }
  }
  if (maxDepth === 0) return undefined;
  const skip = new Set(["node_modules", ".git", "dist", "build", "Intermediate", "Saved", "Binaries"]);
  for (const e of entries) {
    if (e.isDirectory() && !skip.has(e.name)) {
      const hit = findFirstSln(join(dir, e.name), maxDepth - 1);
      if (hit) return hit;
    }
  }
  return undefined;
}

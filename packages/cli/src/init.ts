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
  engine: "unreal" | "unity" | "cpp";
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
  const uprojectAbs = findFirstByExt(cwd, ".uproject", 2);
  const isUnity = existsSync(join(cwd, "ProjectSettings", "ProjectVersion.txt"));
  const engine: "unreal" | "unity" | "cpp" = uprojectAbs ? "unreal" : isUnity ? "unity" : "cpp";
  const solutionAbs = findFirstByExt(cwd, ".sln", 2);
  const solution = solutionAbs ? relative(cwd, solutionAbs).split(sep).join("/") : undefined;
  const uproject = uprojectAbs ? relative(cwd, uprojectAbs).split(sep).join("/") : undefined;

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
  const buildSection =
    engine === "unreal"
      ? [
          `- **Engine:** Unreal Engine (\`${uproject}\`)`,
          "- **Build command (WinGDK / XSX via RunUAT):**",
          "  ```cmd",
          `  RunUAT.bat BuildCookRun -project="${uproject}" -platform=WinGDK -clientconfig=Development -build -cook -stage -pak`,
          "  ```",
          "  (Verify the GDK plugin and `Build/WinGDK/MicrosoftGame.config` or `Build/XSX/MicrosoftGame.config` match your pinned edition.)",
        ]
      : engine === "unity"
        ? [
            "- **Engine:** Unity (GDK project detected via `ProjectSettings/ProjectVersion.txt`)",
            "- **Build notes:** Build through Unity Editor / Unity CLI batchmode with the Microsoft GDK Unity package (`com.microsoft.gdk.tools`) matching edition `" + edition + "`.",
          ]
        : [
            "- **Build command:**",
            "  ```cmd",
            `  cmd /c ""%GameDK%Command Prompts\\GamingDesktopVars.cmd" GamingDesktopVS2026 ${edition} && msbuild "${slnArg}" /p:Configuration=Debug /p:Platform=Gaming.Desktop.x64"`,
            "  ```",
            "  (Use `GamingDesktopVS2022` for Visual Studio 2022. Run the env script and `msbuild` in the same `cmd` process.)",
          ];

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
    `  Call \`search\` with \`await gdk.headers.find({ symbol: "...", edition: "${edition}", platform: "pc" | "xbox" })\` or \`await gdk.headers.parity({ symbols: [...] })\`. Do not use APIs missing from the target platform's headers.`,
    "- **Search PlayFab (763 REST APIs), Xbox docs, publishing guides, CLI commands, and GDK samples in one call:**",
    '  Use `await find(query)` and `await describe(id)` inside `search` rather than guessing payloads or flags.',
    "- **Decode HRESULTs & validate `MicrosoftGame.config`:**",
    "  Use `await gdk.hresult(code)` and `await gdk.gameConfig()` inside `search`.",
    ...buildSection,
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
    const claudeJson = JSON.stringify(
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
    actions.push(writeOrPlanFile(join(cwd, ".mcp.json"), ".mcp.json", claudeJson, opts));
    notes.push(`Or register globally: claude mcp add xbox-codemode -e XBOX_CODEMODE_GDK_EDITION=${edition} -- npx -y xbox-codemode`);
  } else if (client === "codex") {
    notes.push(
      `Add to ~/.codex/config.toml:\n[mcp_servers.xbox_codemode]\ncommand = "npx"\nargs = ["-y", "xbox-codemode"]\n\n[mcp_servers.xbox_codemode.env]\nXBOX_CODEMODE_GDK_EDITION = "${edition}"`,
    );
  }

  return {
    edition,
    detectedEditions: eds.editions,
    engine,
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

function findFirstByExt(dir: string, ext: string, maxDepth: number): string | undefined {
  if (maxDepth < 0) return undefined;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const e of entries) {
    if (e.isFile() && e.name.toLowerCase().endsWith(ext)) {
      return join(dir, e.name);
    }
  }
  if (maxDepth === 0) return undefined;
  const skip = new Set(["node_modules", ".git", "dist", "build", "Intermediate", "Saved", "Binaries"]);
  for (const e of entries) {
    if (e.isDirectory() && !skip.has(e.name)) {
      const hit = findFirstByExt(join(dir, e.name), ext, maxDepth - 1);
      if (hit) return hit;
    }
  }
  return undefined;
}

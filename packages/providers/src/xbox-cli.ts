import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import {
  extractFirstHResultFromText,
  redactSecrets,
  validatePlayFabPath,
  validateXboxCliArgs,
  type EnvSummary,
  type XboxCatalog,
  type XboxCliProvider as IXboxCliProvider,
  type XboxErrorEnvelope,
} from "@xbox-codemode/core";
import type { PlayFabCliDelegator } from "./playfab-http.js";

const execFileAsync = promisify(execFile);

export type ExecFileRunner = (
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number; windowsHide: boolean; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

export interface XboxCliProviderOptions {
  catalog: XboxCatalog;
  allowWrites: boolean;
  binaryPath?: string;
  timeoutMs?: number;
  execRunner?: ExecFileRunner;
}

export class XboxCliProvider implements IXboxCliProvider, PlayFabCliDelegator {
  private readonly binary: string | null;
  private readonly timeoutMs: number;
  private readonly execRunner: ExecFileRunner;

  constructor(private readonly opts: XboxCliProviderOptions) {
    this.binary = opts.execRunner
      ? (opts.binaryPath ?? "xbox")
      : resolveExecutable(
          opts.binaryPath ?? process.env.XBOX_CODEMODE_CLI_PATH ?? process.env.XBOX_MCP_CLI_PATH,
          "xbox",
        );
    this.timeoutMs = opts.timeoutMs ?? 20_000;
    this.execRunner =
      opts.execRunner ??
      ((file, args, options) => execFileAsync(file, args, { ...options, shell: false }));
  }

  isAvailable(): boolean {
    return this.binary !== null;
  }

  getStatus(): EnvSummary["cli"] {
    if (!this.binary) {
      return {
        available: false,
        reason: "Xbox CLI (`xbox`) not found on PATH. Install it or set XBOX_CODEMODE_CLI_PATH.",
      };
    }
    return {
      available: true,
      binary: this.binary,
    };
  }

  async status(): Promise<unknown> {
    return this.call(["auth", "status"]);
  }

  async context(): Promise<unknown> {
    return this.call(["context", "get"]);
  }

  async describe(command?: string): Promise<string> {
    const argv = command
      ? [...command.trim().split(/\s+/).filter(Boolean), "--help"]
      : ["--skill"];
    const res = await this.execRaw(argv, false);
    return res.stdout;
  }

  async call(
    argv: string[],
    opts: { bodyFileJson?: Record<string, unknown> } = {},
  ): Promise<unknown> {
    return this.callInternal(argv, opts, false);
  }

  private async callInternal(
    argv: string[],
    opts: { bodyFileJson?: Record<string, unknown> },
    allowInternalBrokerFlags: boolean,
  ): Promise<unknown> {
    const validated = validateXboxCliArgs(
      argv,
      this.opts.allowWrites,
      (p) => this.opts.catalog.getPlayFabOp(p),
      { allowInternalBrokerFlags },
    );
    const isMeta = validated[0] === "--skill" || validated[0] === "--help" || validated[0] === "--version";
    const finalArgs = [...validated];

    if (!isMeta) {
      // Unconditionally force non-interactive JSON output host-side.
      finalArgs.push("--no-input", "--output", "json-compact");
    }

    let tmpDir: string | undefined;
    try {
      if (opts.bodyFileJson !== undefined) {
        tmpDir = mkdtempSync(join(tmpdir(), "xbox-mcp-body-"));
        const bodyPath = join(tmpDir, `${randomBytes(8).toString("hex")}.json`);
        writeFileSync(bodyPath, JSON.stringify(opts.bodyFileJson), { mode: 0o600, encoding: "utf8" });
        finalArgs.push("--body-file", bodyPath);
      }

      const { stdout } = await this.execRaw(finalArgs, !isMeta);
      const trimmed = stdout.trim();
      if (!trimmed) return null;
      if (isMeta) return trimmed;
      try {
        return redactSecrets(JSON.parse(trimmed));
      } catch {
        return redactSecrets(trimmed);
      }
    } finally {
      if (tmpDir) {
        try {
          rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup
        }
      }
    }
  }

  async callPlayFabApi(opts: {
    path: string;
    body: Record<string, unknown>;
    titleId?: string;
  }): Promise<unknown> {
    const validPath = validatePlayFabPath(opts.path);
    const args = ["playfab", "api", validPath, "--data-only"];
    if (opts.titleId) {
      args.push("--playfab-title-id", opts.titleId);
    }
    return this.callInternal(args, { bodyFileJson: opts.body }, true);
  }

  private async execRaw(argv: string[], expectJsonErrors: boolean): Promise<{ stdout: string; stderr: string }> {
    if (!this.binary) {
      throw makeCliError(
        "CLI_NOT_INSTALLED",
        "Xbox CLI (`xbox`) is not installed or not on PATH.",
        "Install the Xbox CLI or set XBOX_CODEMODE_CLI_PATH, or use PLAYFAB_SECRET_KEY for direct PlayFab API calls.",
      );
    }

    try {
      const result = await this.execRunner(this.binary, argv, {
        timeout: this.timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        env: {
          ...process.env,
          MSYS_NO_PATHCONV: "1",
        },
      });
      return { stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
    } catch (err) {
      const e = err as {
        code?: number | string;
        killed?: boolean;
        signal?: string;
        stdout?: string;
        stderr?: string;
        message?: string;
      };
      const stderr = String(e.stderr ?? "");
      const stderrTail = stderr
        .split(/\r?\n/)
        .slice(-40)
        .join("\n")
        .trim();

      let retryAfterSeconds: number | undefined;
      let parsedMsg: string | undefined;
      let parsedCode: string | undefined;

      if (expectJsonErrors && stderrTail) {
        try {
          const j = JSON.parse(stderrTail) as Record<string, unknown>;
          if (typeof j.retryAfterSeconds === "number") retryAfterSeconds = j.retryAfterSeconds;
          if (typeof j.errorMessage === "string") parsedMsg = j.errorMessage;
          if (typeof j.message === "string" && !parsedMsg) parsedMsg = j.message;
          if (typeof j.error === "string") parsedCode = j.error;
          if (typeof j.code === "string" && !parsedCode) parsedCode = j.code;
        } catch {
          // Non-JSON stderr is fine; keep tail
        }
      }

      const exitCode = typeof e.code === "number" ? e.code : undefined;
      const hint =
        /not signed in|login|unauthorized/i.test(stderrTail)
          ? "Run `xbox auth login` in your terminal to sign in with Entra ID."
          : e.killed
            ? "Command timed out; outcome may be unknown — check target state before retrying."
            : undefined;

      const hresult = extractFirstHResultFromText(`${parsedMsg ?? ""} ${stderrTail}`);
      throw makeCliError(
        parsedCode ?? (e.killed ? "CLI_TIMEOUT" : "CLI_EXIT_NONZERO"),
        parsedMsg ?? e.message ?? `xbox CLI failed (exit ${exitCode ?? "unknown"})`,
        hint,
        exitCode,
        stderrTail || undefined,
        retryAfterSeconds,
        hresult,
      );
    }
  }
}

export function resolveExecutable(explicitPath: string | undefined, baseName: string): string | null {
  if (explicitPath) {
    try {
      accessSync(explicitPath, constants.F_OK);
      return explicitPath;
    } catch {
      return null;
    }
  }

  const pathEnv = process.env.PATH ?? "";
  const isWin = process.platform === "win32";
  const exts = isWin ? [".exe"] : [""];

  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, `${baseName}${ext}`);
      try {
        accessSync(candidate, isWin ? constants.F_OK : constants.X_OK);
        return candidate;
      } catch {
        // continue searching PATH
      }
    }
  }
  return null;
}

function makeCliError(
  code: string,
  message: string,
  hint?: string,
  exitCode?: number,
  stderrTail?: string,
  retryAfterSeconds?: number,
  hresult?: XboxErrorEnvelope["hresult"],
): XboxErrorEnvelope {
  return {
    source: "xbox-cli",
    code,
    message: String(redactSecrets(message)),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(stderrTail ? { stderrTail: String(redactSecrets(stderrTail)) } : {}),
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    ...(hresult ? { hresult } : {}),
    ...(hint ? { hint } : {}),
  };
}

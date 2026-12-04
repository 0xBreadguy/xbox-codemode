import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { GameConfigIssue, GameConfigReport, XboxErrorEnvelope } from "@xbox-codemode/core";

const HEX8_RE = /^[0-9A-Fa-f]{8}$/;
const PLACEHOLDER_TITLE_IDS = new Set(["00000000", "FFFFFFFF", "DEADBEEF", "12345678"]);
const GUID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
const MSA_HEX_RE = /^[0-9A-Fa-f]{16}$/;
const VERSION4_RE = /^\d+\.\d+\.\d+\.\d+$/;
const STORE_ID_RE = /^[A-Za-z0-9]{12}$/;

export function parseMicrosoftGameConfig(xml: string, filePath: string): GameConfigReport {
  // Strip XML comments so commented-out tags don't trigger false matches
  const clean = xml.replace(/<!--[\s\S]*?-->/g, "");

  const identityAttrs = extractTagAttrs(clean, "Identity");
  const shellAttrs = extractTagAttrs(clean, "ShellVisuals");
  const titleId = extractTagText(clean, "TitleId");
  const msaAppId = extractTagText(clean, "MSAAppId");
  const storeId = extractTagText(clean, "StoreId");
  const scid = extractTagText(clean, "SCID") ?? extractTagText(clean, "ServiceConfigurationId");
  const advUser = extractTagText(clean, "AdvancedUserModel");

  const executables: GameConfigReport["executables"] = [];
  const exeRe = /<Executable\b([^>]*?)\/?>/gi;
  let m: RegExpExecArray | null;
  while ((m = exeRe.exec(clean)) !== null) {
    const attrs = parseAttrs(m[1] ?? "");
    if (attrs.Name) {
      executables.push({
        name: attrs.Name,
        ...(attrs.TargetDeviceFamily ? { targetDeviceFamily: attrs.TargetDeviceFamily } : {}),
        ...(attrs.Id ? { id: attrs.Id } : {}),
      });
    }
  }

  const issues: GameConfigIssue[] = [];

  if (!identityAttrs?.Name || !identityAttrs?.Publisher) {
    issues.push({
      severity: "error",
      code: "MISSING_IDENTITY",
      message: "<Identity Name=... Publisher=... Version=... /> is incomplete or missing.",
      hresult: "0x89245110",
    });
  } else if (identityAttrs.Version && !VERSION4_RE.test(identityAttrs.Version)) {
    issues.push({
      severity: "error",
      code: "MALFORMED_IDENTITY_VERSION",
      message: `Identity Version="${identityAttrs.Version}" must be a 4-part version (e.g. 1.0.0.0) for MSIXVC packaging.`,
    });
  }

  if (!titleId) {
    issues.push({
      severity: "warning",
      code: "MISSING_TITLE_ID",
      message: "No <TitleId> found. Required for Xbox Live services, GameSave, and XUser sign-in.",
      hresult: "0x89245108",
    });
  } else {
    if (!HEX8_RE.test(titleId)) {
      issues.push({
        severity: "error",
        code: "MALFORMED_TITLE_ID",
        message: `<TitleId>${titleId}</TitleId> is not a valid 8-character hex value (e.g. 75B12345).`,
        hresult: "0x89245108",
      });
    } else if (PLACEHOLDER_TITLE_IDS.has(titleId.toUpperCase())) {
      issues.push({
        severity: "warning",
        code: "PLACEHOLDER_TITLE_ID",
        message: `<TitleId>${titleId}</TitleId> looks like a template placeholder rather than a Partner Center TitleId.`,
      });
    }
  }

  if (titleId && !msaAppId) {
    issues.push({
      severity: "error",
      code: "MISSING_MSA_APP_ID",
      message: "<TitleId> is set without <MSAAppId>. Xbox user sign-in on PC will fail with E_GAMEUSER_NO_MSAAPPID.",
      hresult: "0x89245115",
    });
  } else if (msaAppId && !MSA_HEX_RE.test(msaAppId) && !GUID_RE.test(msaAppId)) {
    issues.push({
      severity: "error",
      code: "MALFORMED_MSA_APP_ID",
      message: `<MSAAppId>${msaAppId}</MSAAppId> should be a 16-hex MSA App ID or GUID from Partner Center.`,
      hresult: "0x89245113",
    });
  }

  if (!storeId) {
    issues.push({
      severity: "warning",
      code: "MISSING_STORE_ID",
      message: "No <StoreId> configured. Required for Microsoft Store licensing, DLC, and XStore APIs.",
    });
  } else if (!STORE_ID_RE.test(storeId)) {
    issues.push({
      severity: "error",
      code: "MALFORMED_STORE_ID",
      message: `<StoreId>${storeId}</StoreId> should be a 12-character alphanumeric Store ID from Partner Center.`,
    });
  }

  if (scid && !GUID_RE.test(scid)) {
    issues.push({
      severity: "error",
      code: "MALFORMED_SCID",
      message: `<SCID>${scid}</SCID> must be a lowercase GUID (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).`,
    });
  }

  if (executables.length === 0) {
    issues.push({
      severity: "error",
      code: "MISSING_EXECUTABLE",
      message: "No <Executable Name=... /> entry found inside <ExecutableList>.",
    });
  }

  return {
    path: filePath,
    ...(identityAttrs
      ? {
          identity: {
            ...(identityAttrs.Name ? { name: identityAttrs.Name } : {}),
            ...(identityAttrs.Publisher ? { publisher: identityAttrs.Publisher } : {}),
            ...(identityAttrs.Version ? { version: identityAttrs.Version } : {}),
          },
        }
      : {}),
    ...(titleId ? { titleId } : {}),
    ...(msaAppId ? { msaAppId } : {}),
    ...(storeId ? { storeId } : {}),
    ...(scid ? { scid } : {}),
    ...(shellAttrs?.DefaultDisplayName ? { displayName: shellAttrs.DefaultDisplayName } : {}),
    executables,
    ...(advUser !== undefined ? { advancedUserModel: advUser.toLowerCase() === "true" } : {}),
    issues,
  };
}

export function locateAndInspectGameConfig(
  workspaceRoot: string,
  explicitPath?: string,
): GameConfigReport {
  const canonicalRoot = realpathSync(workspaceRoot);
  let candidatePath: string | undefined;

  if (explicitPath) {
    candidatePath = resolve(canonicalRoot, explicitPath);
    if (!existsSync(candidatePath)) {
      throw makeConfigError("GAME_CONFIG_NOT_FOUND", `MicrosoftGame.config not found at "${explicitPath}".`);
    }
  } else {
    candidatePath = findGameConfigInDir(canonicalRoot, 3);
  }

  if (!candidatePath) {
    throw makeConfigError(
      "GAME_CONFIG_NOT_FOUND",
      `No MicrosoftGame.config found under "${canonicalRoot}".`,
      "Pass { path: 'relative/path/to/MicrosoftGame.config' } or run from your GDK game repository.",
    );
  }

  // Always canonicalize and enforce workspace containment (including auto-discovered symlinks!)
  const realTarget = realpathSync(candidatePath);
  if (realTarget !== canonicalRoot && !realTarget.startsWith(canonicalRoot + sep)) {
    throw makeConfigError(
      "PATH_ESCAPE_BLOCKED",
      `Refused to read MicrosoftGame.config outside workspace root.`,
    );
  }

  const xml = readFileSync(realTarget, "utf8");
  return parseMicrosoftGameConfig(xml, realTarget);
}

export function findGameConfigInDir(dir: string, maxDepth: number): string | undefined {
  if (maxDepth < 0) return undefined;
  const direct = join(dir, "MicrosoftGame.config");
  if (existsSync(direct)) return direct;
  if (maxDepth === 0) return undefined;

  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const skip = new Set(["node_modules", ".git", "dist", "build", "Intermediate", "Saved", "Binaries", "obj"]);
  for (const e of entries) {
    if (!e.isDirectory() || skip.has(e.name)) continue;
    const hit = findGameConfigInDir(join(dir, e.name), maxDepth - 1);
    if (hit) return hit;
  }
  return undefined;
}

function extractTagText(xml: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}\\b[^>]*>\\s*([^<]+?)\\s*</${tag}>`, "i");
  const m = xml.match(re);
  return m?.[1]?.trim() || undefined;
}

function extractTagAttrs(xml: string, tag: string): Record<string, string> | undefined {
  const re = new RegExp(`<${tag}\\b([^>]*?)/?>`, "i");
  const m = xml.match(re);
  if (!m?.[1]) return undefined;
  return parseAttrs(m[1]);
}

function parseAttrs(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([A-Za-z_][A-Za-z0-9_:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    if (m[1]) out[m[1]] = m[2] ?? m[3] ?? "";
  }
  return out;
}

function makeConfigError(code: string, message: string, hint?: string): XboxErrorEnvelope {
  return {
    source: "gdk",
    code,
    message,
    ...(hint ? { hint } : {}),
  };
}

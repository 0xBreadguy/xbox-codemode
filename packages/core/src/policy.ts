import type { ConfidentialityTier, PlayFabOpEntry, XboxErrorEnvelope } from "./types.js";

const TITLE_ID_RE = /^[A-Za-z0-9]{3,16}$/;
const PLAYFAB_PATH_RE = /^\/[A-Za-z][A-Za-z0-9]*\/[A-Za-z][A-Za-z0-9_]*$/;

export function validateTitleId(titleId: string | undefined): string {
  if (!titleId || !TITLE_ID_RE.test(titleId.trim())) {
    throw policyError(
      "INVALID_TITLE_ID",
      `Invalid or missing PlayFab TitleId "${titleId ?? ""}". Expected 3-16 alphanumeric characters.`,
      "Set PLAYFAB_TITLE_ID or pass { titleId }.",
    );
  }
  return titleId.trim().toUpperCase();
}

export function validatePlayFabPath(path: string): string {
  const normalized = path.startsWith("/") ? path.trim() : `/${path.trim()}`;
  if (!PLAYFAB_PATH_RE.test(normalized) || normalized.includes("..")) {
    throw policyError(
      "INVALID_PLAYFAB_PATH",
      `Invalid PlayFab API path "${path}". Expected "/<Prefix>/<Operation>" (e.g. "/Admin/GetTitleData").`,
    );
  }
  return normalized;
}

export function buildPlayFabOrigin(titleId: string): string {
  const valid = validateTitleId(titleId);
  return `https://${valid.toLowerCase()}.playfabapi.com`;
}

export function checkPlayFabPolicy(
  op: PlayFabOpEntry | undefined,
  path: string,
  allowWrites: boolean,
): void {
  if (!op) {
    throw policyError(
      "UNKNOWN_OPERATION",
      `PlayFab operation "${path}" is not in the compiled catalog.`,
      "Use find() or search() to discover valid PlayFab API paths.",
    );
  }
  if (op.effect === "auth-token") {
    throw policyError(
      "BLOCKED_CREDENTIAL_OP",
      `Operation "${op.id}" (${op.path}) mints or returns authentication credentials and is blocked inside guest execution to prevent credential exfiltration.`,
      "Authenticate host-side via xbox auth login, PLAYFAB_SECRET_KEY, or PLAYFAB_ENTITY_TOKEN.",
    );
  }
  if (op.effect === "write" && !allowWrites) {
    throw policyError(
      "WRITE_BLOCKED",
      `Operation "${op.id}" (${op.path}) is classified as a write/mutating operation and server is in read-only mode.`,
      "Set XBOX_CODEMODE_ALLOW_WRITES=1 to opt into mutating operations.",
    );
  }
}

// Allowed top-level `xbox` CLI read commands (when XBOX_MCP_ALLOW_WRITES is not set).
const CLI_READ_ALLOWLIST: Record<string, Set<string>> = {
  auth: new Set(["status"]),
  context: new Set(["get", "list"]),
  game: new Set(["list", "get"]),
  seller: new Set(["list"]),
  sandbox: new Set(["list", "get"]),
  audience: new Set(["list", "get"]),
  package: new Set(["list", "get"]),
  playtest: new Set(["list", "get", "diff"]),
  "store-listing": new Set(["get"]),
  pc: new Set(["sandbox"]), // checked below: only `pc sandbox get`
  "test-account": new Set(["list", "get", "status"]),
  xbl: new Set(["config"]), // checked below: only `xbl config list|get`
  playfab: new Set(["title-data", "api"]), // checked below
  info: new Set([""]),
  help: new Set([""]),
};

const CLI_ALLOWED_COMMANDS = new Set(Object.keys(CLI_READ_ALLOWLIST));
// Flags reserved exclusively for the host broker — callers may never supply them directly.
const RESERVED_CLI_FLAGS = new Set([
  "--body-file",
  "--body",
  "--output",
  "-o",
  "--no-input",
  "--data-only",
  "--profile",
  "--client-id",
  "--tenant-id",
  "--scopes",
  "--password",
  "--password-file",
]);
const MUTATING_CLI_FLAGS = new Set(["--confirm", "-y", "--yes"]);

function extractFlagName(arg: string): string {
  const eq = arg.indexOf("=");
  return (eq >= 0 ? arg.slice(0, eq) : arg).toLowerCase();
}

export function validateXboxCliArgs(
  rawArgv: string[],
  allowWrites: boolean,
  lookupPlayFabOp?: (path: string) => PlayFabOpEntry | undefined,
  opts: { allowInternalBrokerFlags?: boolean } = {},
): string[] {
  if (!Array.isArray(rawArgv) || rawArgv.length === 0) {
    throw policyError("INVALID_CLI_ARGS", "xbox.call requires a non-empty argument array (e.g. ['seller', 'list']).");
  }
  const argv = rawArgv.map((a) => String(a));
  for (const arg of argv) {
    if (arg.includes("\0") || arg.includes("\n") || arg.includes("\r")) {
      throw policyError("INVALID_CLI_ARGS", "CLI arguments must not contain null bytes or newlines.");
    }
    const flagName = extractFlagName(arg);
    if (!opts.allowInternalBrokerFlags && RESERVED_CLI_FLAGS.has(flagName)) {
      throw policyError(
        "RESERVED_CLI_FLAG",
        `Flag "${flagName}" is managed by the host broker and cannot be supplied by guest code.`,
        flagName === "--body-file" || flagName === "--body"
          ? "Pass request payloads via the { bodyFileJson } option or playfab.request()."
          : "Output formatting and auth context are controlled host-side.",
      );
    }
    if (!allowWrites && MUTATING_CLI_FLAGS.has(flagName)) {
      throw policyError(
        "WRITE_BLOCKED",
        `Flag "${flagName}" is blocked in read-only mode.`,
        "Set XBOX_CODEMODE_ALLOW_WRITES=1 to permit confirmation/mutating CLI flags.",
      );
    }
  }

  const top = argv[0] ?? "";
  if (top === "--skill" || top === "--version" || top === "--help") {
    if (argv.length > 1) {
      throw policyError("INVALID_CLI_ARGS", `Meta flag "${top}" does not accept extra arguments.`);
    }
    return argv;
  }
  if (!CLI_ALLOWED_COMMANDS.has(top)) {
    throw policyError(
      "UNSUPPORTED_CLI_COMMAND",
      `Unsupported xbox CLI command "${top}". Allowed top-level commands: ${[...CLI_ALLOWED_COMMANDS].join(", ")}.`,
    );
  }
  if (top === "auth" && argv[1] === "login") {
    throw policyError(
      "INTERACTIVE_CLI_BLOCKED",
      "`xbox auth login` is interactive (opens a browser) and cannot run inside MCP.",
      "Run `xbox auth login` directly in your terminal.",
    );
  }

  if (top === "playfab" && argv[1] === "api") {
    const apiPath = argv[2];
    if (!apiPath) {
      throw policyError("INVALID_CLI_ARGS", "`xbox playfab api` requires an API path argument.");
    }
    const validPath = validatePlayFabPath(apiPath);
    if (lookupPlayFabOp) {
      checkPlayFabPolicy(lookupPlayFabOp(validPath), validPath, allowWrites);
    } else if (!allowWrites) {
      throw policyError("WRITE_BLOCKED", "Unable to verify read-only status of PlayFab API call.");
    }
    // Strictly validate trailing flags on `playfab api`
    for (let i = 3; i < argv.length; i++) {
      const tok = argv[i] ?? "";
      if (tok === "--playfab-title-id") {
        validateTitleId(argv[i + 1]);
        i++;
      } else if (opts.allowInternalBrokerFlags && tok === "--data-only") {
        continue;
      } else {
        throw policyError(
          "DISALLOWED_CLI_ARG",
          `Disallowed trailing argument "${tok}" on \`xbox playfab api\`. Only --playfab-title-id is accepted.`,
        );
      }
    }
    return argv;
  }

  if (!allowWrites) {
    const sub = argv[1] ?? "";
    const sub2 = argv[2] ?? "";
    const allowedSubs = CLI_READ_ALLOWLIST[top];
    if (!allowedSubs || (!allowedSubs.has(sub) && !allowedSubs.has(""))) {
      throw policyError(
        "WRITE_BLOCKED",
        `Command "xbox ${top} ${sub}" is not in the read-only allowlist.`,
        "Set XBOX_CODEMODE_ALLOW_WRITES=1 to opt into mutating xbox CLI commands.",
      );
    }
    if (top === "pc" && sub === "sandbox" && sub2 !== "get") {
      throw policyError("WRITE_BLOCKED", "`xbox pc sandbox set` mutates system sandbox (and prompts UAC); blocked in read-only mode.");
    }
    if (top === "xbl" && sub === "config" && !["list", "get"].includes(sub2)) {
      throw policyError("WRITE_BLOCKED", `\`xbox xbl config ${sub2}\` is a mutating command; blocked in read-only mode.`);
    }
    if (top === "playfab" && sub === "title-data" && sub2 !== "get") {
      throw policyError("WRITE_BLOCKED", `\`xbox playfab title-data ${sub2}\` is a mutating command; blocked in read-only mode.`);
    }
  }

  return argv;
}

/**
 * Strictly parse GDK offline markdown YAML frontmatter for `permissioned-type`.
 * Returns null if missing, ambiguous, duplicate, or unrecognized — callers MUST treat null as non-public.
 */
export function parseGdkPermissionedType(markdown: string): ConfidentialityTier | null {
  const lines = markdown.split(/\r?\n/, 40);
  if (lines[0]?.trim() !== "---") return null;

  let found: ConfidentialityTier | null = null;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.trim() === "---") {
      return found;
    }
    const m = line.match(/^permissioned-type\s*:\s*["']?([a-zA-Z]+)["']?\s*$/);
    if (m?.[1]) {
      const val = m[1].toLowerCase();
      if (val !== "public" && val !== "private" && val !== "secret") {
        return null;
      }
      if (found !== null) {
        // Duplicate permissioned-type header is ambiguous -> reject!
        return null;
      }
      found = val;
    }
  }
  return null;
}

export function isTierAllowed(
  tier: ConfidentialityTier | null,
  policy: "public-only" | "private-enabled" | "all-enabled",
): boolean {
  if (!tier) return false;
  if (tier === "public") return true;
  if (tier === "private") return policy === "private-enabled" || policy === "all-enabled";
  if (tier === "secret") return policy === "all-enabled";
  return false;
}

const SECRET_FIELD_RE =
  /(secret|token|password|authorization|sessionticket|x-secretkey|x-entitytoken|keyvalue|uploadurl|downloadurl|connectionstring|sasurl|sastoken|privatekey|clientsecret)/i;

export function redactSecrets(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (depth > 12) return "[REDACTED_DEPTH_LIMIT]";
  if (typeof value === "string") {
    return value
      .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, "$1[REDACTED]")
      .replace(/([?&](?:sig|se|sp|sv|token|key|secret)=)[^&\s"']+/gi, "$1[REDACTED]");
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSecrets(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_FIELD_RE.test(k) && typeof v === "string" && v.length > 0) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactSecrets(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export function policyError(code: string, message: string, hint?: string): XboxErrorEnvelope {
  return {
    source: "policy",
    code,
    message,
    ...(hint ? { hint } : {}),
  };
}

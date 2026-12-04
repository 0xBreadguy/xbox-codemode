```text
__   ______   _____   __    _____ ___  ____  _____ __  __  ___  ____  _____
\ \ / /  _ \ / _ \ \ / /   / ____/ _ \|  _ \| ____|  \/  |/ _ \|  _ \| ____|
 \ V /| |_) | | | \ V /___| |   | | | | | | |  _| | |\/| | | | | | | |  _|
  > < |  _ <| | | |> <____| |___| |_| | |_| | |___| |  | | |_| | |_| | |___
 / . \| |_) | |_| / . \    \_____\___/|____/|_____|_|  |_|\___/|____/|_____|
/_/ \_\____/ \___/_/ \_\
```

# xbox-codemode

[![npm version](https://img.shields.io/npm/v/xbox-codemode.svg)](https://www.npmjs.com/package/xbox-codemode)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-blue.svg)](https://www.typescriptlang.org/)
[![CI](https://github.com/0xBreadguy/xbox-codemode/actions/workflows/ci.yml/badge.svg)](https://github.com/0xBreadguy/xbox-codemode/actions/workflows/ci.yml)
[![PlayFab APIs](https://img.shields.io/badge/PlayFab_REST-763_ops-107C10.svg)](https://github.com/PlayFab/API_Specs)

A local-first **Code Mode** MCP server (plus a bring-your-own Cloudflare Worker) that gives AI coding agents one compact interface to everything you need for Xbox and GDK development.

## Why this exists

Microsoft's official [Xbox docs MCP](https://docs.xbox.com/mcp) is a hosted, read-only Mintlify server for public docs. It doesn't touch PlayFab APIs, Partner Center, the `xbox` CLI, `MicrosoftGame.config`, or your locally installed GDK headers and offline docs—and exposing 763 PlayFab REST endpoints as individual MCP tools would burn through your context window before your agent writes a single line of code.

`xbox-codemode` uses Cloudflare's **Code Mode** pattern: instead of registering hundreds of tools, it exposes **two tools (`search` and `execute`)** totaling roughly ~1,200 tokens of schema overhead. Your agent writes short JavaScript snippets that run inside an isolated sandbox against host-brokered Xbox capabilities:

- **763 PlayFab REST APIs** compiled from all 20 public [`PlayFab/API_Specs`](https://github.com/PlayFab/API_Specs) Swagger files (1,591 deduplicated schemas, lazy cycle-safe `$ref` resolution, ~173 KB gzipped total).
- **`xbox` CLI bridge** for Partner Center, sandboxes, playtests, sellers, test accounts, XBL config, and Entra ID PlayFab calls (`xbox playfab api` with automatic `--no-input --output json-compact` and `0600` temp `--body-file` cleanup).
- **Local edition-pinned GDK context** on Windows (or any mounted GDK folder):
  - `windows/include` vs `xbox/include` header symbol search (signature, doc comments, file/line, `#ifdef` guards).
  - `MicrosoftGame.config` parser & validator (`gdk.gameConfig()` catches missing `MSAAppId`, malformed `TitleId`, placeholder IDs, and missing executables with matching HRESULTs).
  - Offline `GDKDocumentationMarkdown.zip` (or extracted folder) search/read with **strict `permissioned-type: public` NDA filtering by default**.
  - `xberror.exe` HRESULT decoding with a built-in fallback table for macOS/Linux (and automatic `0x8...` decoding on errors).
  - Searchable catalog of 145 public [`Xbox-GDK-Samples`](https://github.com/microsoft/Xbox-GDK-Samples) + exact `GamingDesktopVars.cmd && msbuild` command generation (`buildPlan`).
- **717 indexed `docs.xbox.com` pages** (`llms.txt`, including a dedicated `publishing` certification/publishing filter) plus live `.md` and `docs.xbox.com/mcp` proxying.
- **Project bootstrapper (`xbox-codemode init`)** that detects your GDK edition, `.sln`, and `MicrosoftGame.config`, and writes a tailored `AGENTS.md` + editor MCP config in one command.
- **Bring-your-own Cloudflare Worker (`worker/`)** if you want a remote `/mcp` endpoint hosted on your own Cloudflare account—zero shared bottleneck and your keys never touch someone else's server.

> Unofficial community project; not affiliated with or endorsed by Microsoft or Xbox.

---

## Architecture at a glance

```text
packages/
  spec/             Build-time compiler: 20 PlayFab Swaggers + docs.xbox.com llms.txt + xbox CLI + GDK samples -> ~173 KB gz
  core/             Runtime-agnostic MCP server (zero node:* imports), search/BM25 engine, policy & NDA gates, HRESULT table
  providers/        Shared fetch-only providers (PlayFab HTTP, docs.xbox.com) + Node-only subpath (xbox CLI, local GDK, MicrosoftGame.config)
  sandbox-quickjs/  Cross-platform QuickJS WASM sandbox (32 MB heap cap, interrupt timeout, zero native addons)
  cli/              Bundled stdio MCP binary (`xbox-codemode`, `init`, `doctor`, `setup`)
worker/             Standalone BYO Cloudflare Worker (Free-tier Lite Mode default + Paid Dynamic Worker Code Mode)
```

### The two Code Mode tools

| Tool | Permission boundary | What's available inside `code` |
| --- | --- | --- |
| `search` | Read-only (`readOnlyHint: true`), zero credentials | `env`, `find()` (including `publishing` scope), `describe()`, `catalog.*`, `docs.search/read`, `gdk.editions/resolve/headers/docs/hresult/samples/gameConfig/buildPlan` |
| `execute` | Authenticated (`destructiveHint: true`) | Everything in `search`, plus `playfab.request/paginate` (and `playfab.admin.GetTitleData(...)`), `xbox.status/context/describe/call`, and `results.get(id)` for large truncated outputs |

---

## Quick start (local-first stdio)

Requires Node.js 20+. No clone, no build step, no native C++ addons:

```bash
# Check what's detected on your machine (PlayFab, xbox CLI, %GameDK%, MicrosoftGame.config, NDA policy)
npx -y xbox-codemode doctor

# Bootstrap AGENTS.md + .vscode/mcp.json inside your GDK game repo (add --dry-run to preview)
npx -y xbox-codemode init --client vscode

# Or print copy-paste config snippets for Claude Code, Cursor, VS Code, or Codex
npx -y xbox-codemode setup --client claude
```

#### Claude Code

```bash
claude mcp add xbox-codemode -- npx -y xbox-codemode
```

#### VS Code (`.vscode/mcp.json`)

```json
{
  "servers": {
    "xbox-codemode": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "xbox-codemode"],
      "env": {
        "PLAYFAB_TITLE_ID": "YOUR_TITLE_ID",
        "XBOX_CODEMODE_GDK_EDITION": "261000"
      }
    }
  }
}
```

#### Cursor (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "xbox-codemode": {
      "command": "npx",
      "args": ["-y", "xbox-codemode"],
      "env": {
        "PLAYFAB_TITLE_ID": "YOUR_TITLE_ID",
        "XBOX_CODEMODE_GDK_EDITION": "261000"
      }
    }
  }
}
```

It works out of the box with **zero credentials or GDK installed**—catalog search, TypeScript schema inspection, Xbox docs, public GDK samples, `MicrosoftGame.config` validation, and built-in HRESULT lookup degrade cleanly on macOS and Linux.

---

## Example agent calls

**Find a PlayFab API, inspect its TypeScript schema, and check an HRESULT in one `search` call:**

```js
async () => {
  const hits = await find("title data", { in: ["playfab"], limit: 5 });
  const schema = await describe("Admin.GetTitleData");
  const hr = await gdk.hresult("0x8015DC12");
  return { hits, schema, hr };
}
```

**Verify a GDK header, validate `MicrosoftGame.config`, and check publishing guides:**

```js
async () => {
  const decls = await gdk.headers.find({ symbol: "XUserAddAsync", platform: "pc" });
  const config = await gdk.gameConfig();
  const certGuides = await find("certify", { in: ["publishing"], limit: 5 });
  return { decls, config, certGuides };
}
```

**Query PlayFab (automatically routes through `xbox auth login` Entra ID or host-injected `PLAYFAB_SECRET_KEY`):**

```js
async () => {
  const titleData = await playfab.admin.GetTitleData({ Keys: ["Season", "Motd"] });
  const segments = await playfab.paginate("/Admin/GetAllSegments", {}, { maxPages: 5 });
  return { titleData: titleData.data, segmentCount: segments.items.length };
}
```

---

## Bring-your-own Cloudflare Worker (`worker/`)

Want a remote Streamable HTTP MCP endpoint (`https://<your-worker>.workers.dev/mcp`) for PlayFab + Xbox Docs without hosting a shared multi-tenant proxy? Deploy `worker/` to your own Cloudflare account:

```bash
cd worker

# Required whenever PlayFab credentials are set (Worker fails closed with 503 otherwise)
npx wrangler secret put XBOX_CODEMODE_BEARER_TOKEN
npx wrangler secret put PLAYFAB_TITLE_ID
npx wrangler secret put PLAYFAB_SECRET_KEY

# Free-plan safe deploy (Lite Mode: search_xbox, describe_xbox, execute_playfab)
pnpm run deploy

# Or on Workers Paid plan with Dynamic Worker Loader (full 2-tool Code Mode)
pnpm run deploy:codemode
```

Why two configs? Cloudflare's Dynamic Workers (`worker_loaders`) require the Workers Paid plan, and the Free plan's ~10 ms CPU ceiling is too tight to spin up QuickJS WASM per request. The same Worker bundle inspects `env.LOADER` at runtime:
- **Free plan (`wrangler.jsonc`):** runs compact 3-tool Lite Mode over the same 763-op catalog and host broker (~312 KB gzipped upload).
- **Paid plan (`wrangler.codemode.jsonc`):** runs full 2-tool Code Mode (`search` + `execute`) inside an ephemeral Dynamic Worker isolate with `globalOutbound: null`.

---

## Security & GDKX NDA guardrails

This tool touches production PlayFab titles, Entra ID admin sessions, and potentially confidential GDKX files, so it's defensive by default:

1. **Isolated sandbox, zero secret access:** Local code runs inside a fresh QuickJS WASM runtime per call (32 MB memory cap, 512 KB stack cap, interrupt deadline, no `process`/`fs`/`fetch`/`require`). Credentials are injected strictly host-side onto validated `https://<titleId>.playfabapi.com/<path>` requests with `redirect: "error"`.
2. **Credential-minting PlayFab endpoints are blocked:** Operations like `/Authentication/GetEntityToken` and `LoginWith*` cannot run inside guest code so tokens can't leak back into model context.
3. **Read-only by default:** PlayFab uses `POST` even for reads, so every operation is classified as `read`, `write`, or `auth-token`. Mutating PlayFab calls and mutating `xbox` CLI commands are blocked unless you explicitly set `XBOX_CODEMODE_ALLOW_WRITES=1`.
4. **No shell interpolation:** `xbox` and `xberror` are always spawned via `execFile` (`shell: false`, `MSYS_NO_PATHCONV=1`), with `--body-file` written to an owner-only (`0600`) temp file and deleted in `finally`.
5. **GDKX NDA protection:** Offline GDK docs (`GDKDocumentationMarkdown.zip` or extracted folders) have their YAML frontmatter parsed **before** indexing. By default, only unambiguous `permissioned-type: public` files are admitted—missing, duplicate, `private`, and `secret` pages are dropped completely (even from titles and snippets). Opting into `private` requires `XBOX_CODEMODE_ALLOW_CONFIDENTIAL=private` and should only be used with org-approved AI tools.
6. **Worker fails closed:** If you add `PLAYFAB_SECRET_KEY` or `PLAYFAB_ENTITY_TOKEN` to the BYO Worker without `XBOX_CODEMODE_BEARER_TOKEN`, `/mcp` refuses requests with HTTP `503`.

---

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PLAYFAB_TITLE_ID` | — | Default PlayFab TitleId (falls back to `XBOX_PLAYFAB_TITLE_ID`) |
| `PLAYFAB_SECRET_KEY` | — | Host-only PlayFab Title Secret Key |
| `PLAYFAB_ENTITY_TOKEN` | — | Host-only PlayFab Title Entity Token |
| `XBOX_CODEMODE_ALLOW_WRITES` | `0` | Set to `1` to allow mutating PlayFab / `xbox` CLI operations |
| `XBOX_CODEMODE_GDK_EDITION` | — | Pin a specific GDK edition (e.g. `261000`) under `%GameDK%` |
| `XBOX_CODEMODE_GAMEDK_ROOT` | `%GameDK%` | Override GDK root directory |
| `XBOX_CODEMODE_GDK_DOCS_DIR` | — | Point at an extracted `GDKDocumentationMarkdown` directory |
| `XBOX_CODEMODE_GDK_SAMPLES_DIR` | — | Optional local `Xbox-GDK-Samples` checkout path |
| `XBOX_CODEMODE_ALLOW_CONFIDENTIAL` | `public-only` | Set to `private` (org-approved tools only) to include `permissioned-type: private` GDKX docs |
| `XBOX_CODEMODE_CLI_PATH` | `xbox` on `PATH` | Explicit path to the `xbox` CLI binary |
| `XBOX_CODEMODE_MAX_TOKENS` | `6000` | Output truncation cap before spilling to `results.get(id)` |
| `XBOX_CODEMODE_OFFLINE_DOCS_ONLY` | `0` | Set to `1` to disable live `docs.xbox.com` network fetches |

---

## Development & verification

```bash
pnpm run compile:catalog      # Re-fetch & recompile PlayFab/Docs/CLI/Samples catalog (pass -- --offline to use cache)
pnpm run build                # Build core, providers, QuickJS sandbox, and bundled CLI
pnpm run typecheck            # Typecheck all 6 workspace packages (core enforces zero Node types)
pnpm run check:core-neutral   # Verify zero node:* leaks via esbuild --platform=neutral
pnpm run check:worker-dry-run # Verify wrangler deploy --dry-run bundle & gzip size
pnpm run test                 # Run full Vitest suite (catalog, sandbox DoS, mock GDK/CLI, stdio E2E, Worker)
```

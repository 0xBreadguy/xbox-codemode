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

Microsoft's official [Xbox docs MCP](https://docs.xbox.com/mcp) is a hosted, read-only Mintlify server for public docs. It doesn't touch PlayFab APIs, Partner Center, the `xbox` CLI, `MicrosoftGame.config`, or your locally installed GDK headers and offline docs—and exposing 763 PlayFab REST endpoints as individual MCP tools would blow past most context windows before your agent writes a single line of code.

`xbox-codemode` uses Cloudflare's **Code Mode** pattern: instead of registering hundreds of tools, it exposes **two tools (`search` and `execute`)** plus zero-token MCP Prompts and Resources.

### Measured token savings (`pnpm run bench:tokens`)

| Mode | Tools registered | Schema chars | Est. tokens (~4 chars/tok) | Reduction vs naive |
| --- | ---: | ---: | ---: | ---: |
| Naive PlayFab MCP (1 tool / endpoint) | 763 | 751,263 | ~187,816 | baseline |
| **xbox-codemode (Code Mode)** | **2** | **4,614** | **~1,154** | **-99.39%** |
| xbox-codemode Worker (Free Lite Mode) | 3 | 2,214 | ~554 | -99.71% |

### What's inside

- **763 PlayFab REST APIs** compiled from all 20 public [`PlayFab/API_Specs`](https://github.com/PlayFab/API_Specs) Swagger files (1,591 deduplicated schemas, lazy cycle-safe `$ref` resolution, ~173 KB gzipped). Includes **automatic host-side `PLAYFAB_SECRET_KEY` → Title `X-EntityToken` exchange** so all ~400 modern Entity, Economy v2, MPS, Lobby, and Matchmaking APIs work out of the box without credentials ever entering guest JS.
- **`xbox` CLI bridge** for Partner Center, sandboxes, playtests, sellers, test accounts, XBL config, and Entra ID PlayFab calls (`xbox playfab api` with automatic `--no-input --output json-compact` and `0600` temp `--body-file` cleanup).
- **Local edition-pinned GDK context** on Windows (or any mounted GDK folder):
  - `windows/include` vs `xbox/include` header search, **edition diffing** (`gdk.headers.diff`), and **PC vs Console parity checks** (`gdk.headers.parity`).
  - `MicrosoftGame.config` parser & validator (`gdk.gameConfig()` catches missing `MSAAppId`, malformed `TitleId`/`StoreId`/`SCID`/4-part version, placeholder IDs, and missing executables with matching HRESULTs).
  - Offline `GDKDocumentationMarkdown.zip` (or extracted folder) search/read with **strict `permissioned-type: public` NDA filtering by default**.
  - `xberror.exe` HRESULT decoding with a built-in fallback table for macOS/Linux (and automatic `0x8...` decoding on errors).
  - Searchable catalog of 145 public [`Xbox-GDK-Samples`](https://github.com/microsoft/Xbox-GDK-Samples) + exact `GamingDesktopVars.cmd && msbuild` command generation (`buildPlan`).
- **717 indexed `docs.xbox.com` pages** (`llms.txt`, with a dedicated `publishing` certification/publishing filter) + cached live `.md` and `docs.xbox.com/mcp` proxying.
- **Zero-token MCP Prompts & Resources:** slash prompts (`xbox-diagnose-hresult`, `xbox-port-api`, `gdk-cert-preflight`, `playfab-audit-title`) and live resources (`xbox://env`, `xbox://catalog/services`, `xbox://project/gameconfig`, `xbox://hresult/{code}`).
- **Engine-aware project bootstrapper (`npx -y xbox-codemode init`):** detects C++ `.sln`, Unreal `.uproject`, or Unity projects + `%GameDK%` editions + `MicrosoftGame.config` and writes a tailored `AGENTS.md` + editor MCP config.
- **Bring-your-own Cloudflare Worker (`worker/`)** for a remote `/mcp` endpoint hosted on your own Cloudflare account—zero shared bottleneck and your keys never touch someone else's server.

> Unofficial community project; not affiliated with or endorsed by Microsoft or Xbox.

---

## Quick start (local-first stdio)

Requires Node.js 20+. No clone, no build step, no native C++ addons:

[![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_MCP-007ACC?logo=visualstudiocode)](vscode:mcp/install?%7B%22name%22%3A%22xbox-codemode%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22xbox-codemode%22%5D%7D)
[![Install in Cursor](https://img.shields.io/badge/Cursor-Install_MCP-111111)](cursor://anysphere.cursor-deeplink/mcp/install?name=xbox-codemode&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsInhib3gtY29kZW1vZGUiXX0%3D)

```bash
# Try a 50ms live QuickJS Code Mode demo right in your terminal (zero credentials needed)
npx -y xbox-codemode demo

# Check what's detected on your machine (PlayFab, xbox CLI, %GameDK%, MicrosoftGame.config, NDA policy)
npx -y xbox-codemode doctor          # add --json for machine-readable output

# Bootstrap AGENTS.md + editor MCP config inside your GDK / Unreal / Unity repo
npx -y xbox-codemode init --client vscode   # or cursor | claude | codex (add --dry-run to preview)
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

#### Cursor (`.cursor/mcp.json`) or Claude project (`.mcp.json`)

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

## Architecture at a glance

```text
packages/
  spec/             Build-time compiler: 20 PlayFab Swaggers + docs.xbox.com llms.txt + xbox CLI + GDK samples -> ~173 KB gz
  core/             Runtime-agnostic MCP server (zero node:* imports), BM25 search, policy/NDA gates, Prompts/Resources, HRESULT table
  providers/        Shared fetch-only providers (PlayFab HTTP + auto EntityToken exchange, docs.xbox.com cache) + Node-only subpath (xbox CLI, local GDK, MicrosoftGame.config)
  sandbox-quickjs/  Cross-platform QuickJS WASM sandbox (32 MB heap cap, interrupt timeout, zero native addons)
  cli/              Bundled unscoped npm binary (`xbox-codemode`, `demo`, `doctor`, `init`, `setup`)
worker/             BYO Cloudflare Worker (Free-tier Lite Mode default + Paid Dynamic Worker Code Mode)
skills/             Portable companion Agent Skill (`skills/xbox-codemode/SKILL.md`)
```

### The two Code Mode tools

| Tool | Permission boundary | What's available inside `code` (all helpers are async — use `await`) |
| --- | --- | --- |
| `search` | Read-only (`readOnlyHint: true`), zero credentials | `env`, `find()` (including `publishing` scope), `describe()`, `catalog.*`, `docs.search/read`, `gdk.editions/resolve/headers.{find,diff,parity}/docs/hresult/samples/gameConfig/buildPlan` |
| `execute` | Authenticated (`destructiveHint: true`) | Everything in `search`, plus `playfab.request/paginate` (and `playfab.admin.GetTitleData(...)`), `xbox.status/context/describe/call`, and `results.get(id)` for spilled local outputs |

---

## Example agent calls

**Find a PlayFab API, inspect its TypeScript schema, and decode an HRESULT in one `search` call:**

```js
async () => {
  const hits = await find("title data", { in: ["playfab"], limit: 5 });
  const sig = await describe("Admin.GetTitleData");
  const hr = await gdk.hresult("0x8015DC12");
  return { hits, sig, hr };
}
```

**Diff GDK editions, check PC vs Xbox console header parity, and validate `MicrosoftGame.config`:**

```js
async () => {
  const diff = await gdk.headers.diff({ symbol: "XUserAddAsync", from: "251000", to: "261000", platform: "pc" });
  const parity = await gdk.headers.parity({ symbols: ["XUserAddAsync", "XStoreQueryGameAndDlcPackageUpdatesAsync"] });
  const config = await gdk.gameConfig();
  return { diff, parity, config };
}
```

**Query PlayFab (automatically routes via `xbox auth login` Entra ID, `PLAYFAB_SECRET_KEY`, or host-exchanged Title `X-EntityToken`):**

```js
async () => {
  const titleData = await playfab.admin.GetTitleData({ Keys: ["Season", "Motd"] });
  const builds = await playfab.request("/MultiplayerServer/ListBuildSummariesV2", {});
  const segments = await playfab.paginate("/Admin/GetAllSegments", {}, { maxPages: 5 });
  return { titleData: titleData.data, builds: builds.data, segmentCount: segments.items.length };
}
```

---

## Bring-your-own Cloudflare Worker (`worker/`)

Want a remote Streamable HTTP MCP endpoint (`https://<your-worker>.workers.dev/mcp`) for PlayFab + Xbox Docs hosted on your own Cloudflare account? Clone the repo and deploy from the workspace root (so workspace packages resolve cleanly):

```bash
git clone https://github.com/0xBreadguy/xbox-codemode.git
cd xbox-codemode
pnpm install
pnpm run build

# Set secrets on your Cloudflare Worker (Worker fails closed with 503 if PlayFab creds lack a bearer token)
pnpm --filter @xbox-codemode/worker exec wrangler secret put XBOX_CODEMODE_BEARER_TOKEN
pnpm --filter @xbox-codemode/worker exec wrangler secret put PLAYFAB_TITLE_ID
pnpm --filter @xbox-codemode/worker exec wrangler secret put PLAYFAB_SECRET_KEY

# Free-plan safe deploy (Lite Mode: search_xbox, describe_xbox, execute_playfab)
pnpm --filter @xbox-codemode/worker run deploy

# Or on Workers Paid plan with Dynamic Worker Loader (full 2-tool Code Mode)
pnpm --filter @xbox-codemode/worker run deploy:codemode
```

Why two configs? Cloudflare's Dynamic Workers (`worker_loaders`) require the Workers Paid plan, and the Free plan's ~10 ms CPU ceiling is too tight to instantiate QuickJS WASM per request. The same Worker bundle inspects `env.LOADER` at runtime:
- **Free plan (`worker/wrangler.jsonc`):** runs compact 3-tool Lite Mode over the same 763-op catalog and host broker (~312 KB gzipped upload).
- **Paid plan (`worker/wrangler.codemode.jsonc`):** runs full 2-tool Code Mode (`search` + `execute`) inside an ephemeral Dynamic Worker isolate with `globalOutbound: null`.

---

## Security & GDKX NDA guardrails

This tool touches production PlayFab titles, Entra ID admin sessions, and potentially confidential GDKX files, so it's defensive by default:

1. **Isolated sandbox, zero secret access:** Local code runs inside a fresh QuickJS WASM runtime per call (32 MB memory cap, 512 KB stack cap, interrupt deadline, no `process`/`fs`/`fetch`/`require`). Credentials—including host-exchanged Title `X-EntityToken`s—are injected strictly host-side onto validated `https://<titleId>.playfabapi.com/<path>` requests with `redirect: "error"`.
2. **Credential-minting PlayFab endpoints are blocked from guest code:** Operations like `/Authentication/GetEntityToken` and `LoginWith*` cannot be called by guest snippets so tokens can't leak into model context.
3. **Read-only by default:** PlayFab uses `POST` even for reads, so every operation is classified as `read`, `write`, or `auth-token`. Mutating PlayFab calls and mutating `xbox` CLI commands are blocked unless you explicitly set `XBOX_CODEMODE_ALLOW_WRITES=1`.
4. **No shell interpolation:** `xbox` and `xberror` are always spawned via `execFile` (`shell: false`, `MSYS_NO_PATHCONV=1`), with `--body-file` written to an owner-only (`0600`) temp file and deleted in `finally`.
5. **GDKX NDA protection:** Offline GDK docs (`GDKDocumentationMarkdown.zip` or extracted folders) have their YAML frontmatter parsed **before** indexing. By default, only unambiguous `permissioned-type: public` files are admitted—missing, duplicate, `private`, and `secret` pages are dropped completely (even from titles and snippets). Opting into `private` requires `XBOX_CODEMODE_ALLOW_CONFIDENTIAL=private` and should only be used with org-approved AI tools.
6. **Worker fails closed:** If you add `PLAYFAB_SECRET_KEY` or `PLAYFAB_ENTITY_TOKEN` to the BYO Worker without `XBOX_CODEMODE_BEARER_TOKEN`, `/mcp` refuses requests with HTTP `503`.

---

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PLAYFAB_TITLE_ID` | — | Default PlayFab TitleId (falls back to `XBOX_PLAYFAB_TITLE_ID`) |
| `PLAYFAB_SECRET_KEY` | — | Host-only PlayFab Title Secret Key (also auto-exchanged for Title `X-EntityToken` when needed) |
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
pnpm run bench:tokens         # Reproduce the Code Mode vs naive PlayFab token benchmark table
pnpm run test                 # Run full Vitest suite (catalog, sandbox DoS, mock GDK/CLI, stdio E2E, Worker)
```

---

## Glama MCP directory

You can inspect the tools, quality score, and test the server online with [MCP Inspector](https://glama.ai/mcp/inspector) via its [Glama listing](https://glama.ai/mcp/servers/0xBreadguy/xbox-codemode):

<a href="https://glama.ai/mcp/servers/0xBreadguy/xbox-codemode">
  <img width="380" height="200" src="https://glama.ai/mcp/servers/0xBreadguy/xbox-codemode/badge" alt="xbox-codemode MCP server" />
</a>

# AGENTS.md — xbox-codemode

Guidance for AI coding agents and contributors working in this repository.

## Workspace layout

- `packages/spec/` — Build-time catalog compiler (`pnpm run compile:catalog`). Fetches the 20 public `PlayFab/API_Specs` Swaggers, `docs.xbox.com/llms.txt`, `xbox` CLI command reference, and `Xbox-GDK-Samples` into `packages/core/src/generated/`.
- `packages/core/` — Runtime-agnostic MCP server (`@xbox-codemode/core`): BM25/catalog search, schema resolver, policy & NDA gates, HRESULT table, Code Mode (2 tools) + Lite Mode (3 tools), MCP Prompts & Resources.
- `packages/providers/` — Shared fetch-only providers (`src/index.ts`: PlayFab HTTP + auto Title EntityToken exchange, `docs.xbox.com` proxy) and Node-only providers (`src/node.ts`: `xbox` CLI bridge, local GDK headers/docs/HRESULTs, `MicrosoftGame.config`).
- `packages/sandbox-quickjs/` — Cross-platform QuickJS WASM sandbox (`quickjs-emscripten`, zero native addons).
- `packages/cli/` — Published unscoped npm binary (`xbox-codemode`). Bundles internal workspace packages into `dist/cli.js` via `tsup` so `npx -y xbox-codemode` has zero `@xbox-codemode/*` runtime deps.
- `worker/` — Standalone BYO Cloudflare Worker (`wrangler.jsonc` Free-tier Lite Mode default; `wrangler.codemode.jsonc` Paid Dynamic Worker Code Mode).
- `skills/xbox-codemode/SKILL.md` — Portable companion skill for end users.
- `test/` — Vitest suite covering catalog integrity, QuickJS sandbox isolation/DoS, synthetic GDK/CLI/PlayFab fixtures, live stdio E2E, and Worker HTTP MCP.

## Non-negotiable invariants

1. **Keep the 2-tool Code Mode surface (`search` + `execute`).** Do not add new top-level MCP tools. Expose new capabilities as sandbox globals (`GUEST_RUNTIME_PRELUDE`), zero-token MCP Prompts, or MCP Resources.
2. **Keep `@xbox-codemode/core` and `packages/providers/src/index.ts` strictly runtime-agnostic.** Zero `node:*` imports, zero `@types/node` globals (`packages/core/tsconfig.json` enforces `"types": []`). Always verify with `pnpm run check:core-neutral` and `pnpm run check:worker-dry-run`.
3. **Never weaken security or GDKX NDA boundaries:**
   - Credentials (`PLAYFAB_SECRET_KEY`, `PLAYFAB_ENTITY_TOKEN`, host-exchanged Title `X-EntityToken`) stay host-only and are never exposed to guest JS.
   - PlayFab uses `POST` for reads. Keep `packages/spec/src/compile.ts` conservative: credential/token/SAS/key endpoints are `auth-token` (blocked from guest code); mutating ops (including `Export*` and `Resolve*`) are `write` (blocked unless `XBOX_CODEMODE_ALLOW_WRITES=1`).
   - `xbox` CLI spawns via `execFile(..., { shell: false })` only; reserved flags (`--body-file`, `--output`, `-o`, `--no-input`, `--profile`, etc.) are broker-managed and rejected if supplied by callers.
   - Offline GDK Markdown docs must parse `permissioned-type` frontmatter **before** indexing and admit only `public` by default. GDKX console headers (`xbox/include`) are also blocked in `public-only` mode.
   - Canonical `realpath` containment applies to both explicit and auto-discovered `MicrosoftGame.config` and GDK paths.
   - `worker/` must fail closed (`503`) whenever PlayFab credentials OR `ALLOW_WRITES=1` are configured without `XBOX_CODEMODE_BEARER_TOKEN`.
4. **Do not hand-edit `packages/core/src/generated/*.json`.** Update `packages/spec/src/compile.ts` and regenerate with `pnpm run compile:catalog` (pass `-- --offline` to reuse `.cache/spec/`).
5. **Keep version numbers in sync on releases.** Update `packages/core/src/version.ts`, all `package.json` files, and `server.json` together. `release.yml` refuses to publish unless the `v*` tag is on `origin/main` and matches `packages/cli/package.json`.

## Verification commands

Run every relevant check before committing or opening a PR:

```bash
pnpm run build                 # Build all workspace packages + bundled CLI
pnpm run typecheck             # Typecheck all 6 workspace projects
pnpm run check:core-neutral    # Verify zero node:* leaks into core/shared providers
pnpm run check:worker-dry-run  # Verify Cloudflare Worker bundle & gzip size
pnpm run test                  # Run full Vitest suite (Linux, macOS, Windows)
pnpm audit --prod --audit-level=low
```

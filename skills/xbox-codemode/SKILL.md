---
name: xbox-codemode
description: Use the xbox-codemode MCP server (search + execute) for low-token Xbox, PlayFab (763 REST APIs), Xbox CLI, Xbox Docs, and version-pinned local GDK development.
---

# Xbox Code Mode Workflow

Use `xbox-codemode` (`search` for read-only lookups, `execute` for authenticated calls) instead of guessing PlayFab payloads, `xbox` CLI flags, or GDK header signatures.

## 1. Read-only discovery (`search`)

All helper functions inside `search` and `execute` are async—always `await` them.

- **Find APIs, CLI commands, docs, publishing guides, or samples:**
  ```js
  async () => {
    const hits = await find("title data", { in: ["playfab"], limit: 5 });
    const sig = await describe("Admin.GetTitleData");
    return { hits, sig };
  }
  ```
- **Verify GDK headers for your pinned edition before writing C++:**
  ```js
  async () => ({
    parity: await gdk.headers.parity({ symbols: ["XUserAddAsync", "XStoreQueryGameAndDlcPackageUpdatesAsync"] }),
    decls: await gdk.headers.find({ symbol: "XUserAddAsync", platform: "pc" }),
  })
  ```
- **Compare GDK editions during an upgrade:**
  ```js
  async () => await gdk.headers.diff({ symbol: "XUserAddAsync", from: "251000", to: "261000", platform: "pc" })
  ```
- **Decode HRESULTs & validate `MicrosoftGame.config`:**
  ```js
  async () => ({
    hr: await gdk.hresult("0x8015DC12"),
    config: await gdk.gameConfig(),
  })
  ```

## 2. Authenticated operations (`execute`)

- **PlayFab:** Call `await playfab.request("/Admin/GetTitleData", { Keys: ["Season"] })` or `await playfab.admin.GetTitleData(...)`. Modern Entity/Economy v2/MPS endpoints automatically exchange `PLAYFAB_SECRET_KEY` for a Title `X-EntityToken` host-side; guest code never sees credentials.
- **Pagination:** Use `await playfab.paginate("/Admin/GetAllSegments", {}, { maxPages: 5, maxItems: 250 })`. Check `more` and `truncatedInPage`.
- **Xbox CLI:** Use `await xbox.status()`, `await xbox.context()`, or `await xbox.call(["seller", "list"])`. Never pass shell strings.
- **Large results:** If an output spills with `{ truncated: true, resultId }`, filter it in a follow-up `execute` call via `await results.get(resultId)`.

## 3. Safety & NDA rules

- Read-only by default; mutating PlayFab and `xbox` CLI calls require `XBOX_CODEMODE_ALLOW_WRITES=1`.
- Offline GDK docs expose `permissioned-type: public` only by default. Never copy `private` or `secret` GDKX content into public repos or unapproved AI tools.
- Before handing back GDK code changes, check `HRESULT` handling, `XAsync` completion/cancellation, handle cleanup (`0x89240105`), and target platform header parity.

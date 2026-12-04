# Security Policy

## Reporting a vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities, credential leaks, or sandbox escapes.

Instead, report privately via [GitHub Security Advisories](https://github.com/0xBreadguy/xbox-codemode/security/advisories/new) on `0xBreadguy/xbox-codemode`. Include:
- Affected component (`sandbox-quickjs`, `providers`, `worker`, `core`, `cli`) and version
- Minimal reproduction steps or proof of concept
- Any suggested fix or mitigation

Never attach real PlayFab Secret Keys, Entra ID tokens, or confidential/NDA GDKX headers or documentation to any issue, PR, or advisory.

## Security model

- **Local stdio mode** executes model-generated JS inside a fresh QuickJS WASM runtime per call (32 MB heap cap, 512 KB stack cap, interrupt timeout, host-call concurrency/count caps) with no `process`, `fs`, `fetch`, or `require`.
- **Host-brokered credentials:** PlayFab Secret Keys, Entity Tokens, and host-exchanged Title Entity Tokens never enter guest memory. `xbox` CLI is invoked via `execFile` (`shell: false`) with reserved flags blocked from caller input.
- **Read-only & public-only by default:** Mutating PlayFab / `xbox` CLI operations require `XBOX_CODEMODE_ALLOW_WRITES=1`. Offline GDK docs and GDKX `xbox/include` headers enforce `permissioned-type: public` unless `XBOX_CODEMODE_ALLOW_CONFIDENTIAL=private` is explicitly enabled for org-approved tools.
- **BYO Cloudflare Worker** fails closed (`503`) if PlayFab credentials or write mode are enabled without `XBOX_CODEMODE_BEARER_TOKEN`.

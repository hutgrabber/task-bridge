# Connector research findings (phase 5 input)

Produced by a research subagent on 2026-12-12; the prototype in `connector-prototype/` was
re-run by the main session (9/9 tests passing in the Workers runtime) before being saved here.
The prototype is reference code, not part of the build (it is outside `tsconfig` and `vitest`
includes).

## Recommendation
- `@cloudflare/workers-oauth-provider@1.4.2` (no dependencies of its own).
- `@modelcontextprotocol/server@2.5.0` (MCP SDK v2; pulls `@modelcontextprotocol/core` and
  `@opentelemetry/api`) using its fetch-native `createMcpHandler(factory)`. No Durable Object.
  Auth props reach tools via `authInfo.extra.props` (`ctx.props` from the provider).
- `zod@^4` for tool input schemas.
- Not `agents`: `McpAgent` is deprecated; its stateless helper wraps the SDK's own, pins an older
  SDK, needs `nodejs_compat`, and is 16 MB installed for the same bundle size.
- Storage: Workers KV binding `OAUTH_KV` (hard-coded by the library; no D1 option). Deviation from
  CLAUDE.md 1.3 ("oauth state" in D1); recorded as decision D10.
- Bundle (dry run): 1522 KiB, 276 KiB gzip. Mostly zod, then the SDK, then the provider.

## Verified in the Workers runtime (prototype tests)
- `/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource/mcp` served.
- Unauthenticated POST `/mcp` → 401 with `resource_metadata` in `WWW-Authenticate`.
- Static bearer token on `/mcp` → 401 `invalid_token`.
- OAuth token on `/v1/*` → 401 (our own bearer check; the provider never inspects non-API routes).
- Full flow with GitHub mocked: dynamic registration → consent → GitHub → callback → token →
  MCP `initialize` → `tools/call`.
- Non-allowlisted GitHub id → `access_denied` redirect, no code issued.
- Tokens can be minted in tests without a browser: `getOAuthApi(options, env)` → `createClient` →
  `parseAuthRequest` → `completeAuthorization` → token endpoint.
- GitHub mocking: `vi.spyOn(globalThis, "fetch")` while invoking the Worker's default export with
  `createExecutionContext`. The vitest plugin 1.11 no longer exports `fetchMock`.

## Provider behaviour (from its dist and docs)
- Routes under `apiRoute` require a KV-backed token; anything else gets 401 `invalid_token`.
- Non-API paths go to `defaultHandler` untouched, so `/v1/*` stays fully ours.
- Dynamic client registration is on when `clientRegistrationEndpoint` is set; PKCE S256 required
  for public clients. Refresh tokens rotate. Defaults: access 1 hour, refresh 30 days.
- Helpers: `listUserGrants`, `revokeGrant`, consent and upstream helpers.

## Claude custom connector requirements (fetched from Claude's connector authentication docs)
- Transport: Streamable HTTP (legacy SSE still accepted, being deprecated).
- Auth specs followed: MCP 2025-03-26, 2025-06-18, 2025-11-25.
- Client registration: dynamic registration, Client ID Metadata Documents, or a manually entered
  client ID.
- PKCE S256 always. A 401 with `resource_metadata` is what starts sign-in.
- Callback URL: `https://claude.ai/api/mcp/auth_callback` (Claude Code uses a loopback port).
- **A static-header credential option now exists for custom connectors.** Kept OAuth anyway, as
  CLAUDE.md 5.2 prefers: no long-lived secret stored in Claude's settings.
- Claude uses only the first `authorization_servers` entry and allows 10 seconds for discovery,
  registration, and token endpoints. A strict `Origin` check would break Claude.

## From memory, not verified
- GitHub OAuth Apps accept PKCE. `GET /user` works with an unscoped token.
- KV free tier: 1,000 writes per day. Workers Free bundle limit 3 MB compressed.

## Gotchas
1. `resourceMetadata.resource` must equal the URL entered in Claude exactly
   (`https://tasks.hutlab.dev/mcp`); tokens are bound to it, so tests use that origin.
2. Dynamic registration is unauthenticated and each registration is a KV write: an attacker can
   burn the daily free write quota and block sign-ins for the day (availability, not access).
   Mitigations chosen in decision D11.
3. Never set `resolveExternalToken` (it would accept non-provider bearer tokens on `/mcp`).
4. Compare `String(user.id)` to `ALLOWED_GITHUB_USER_ID` before `completeAuthorization`. GitHub
   needs a `User-Agent` header; the token exchange needs `Accept: application/json`.
5. The prototype exposes `/v1/admin/revoke-grants` behind the REST bearer token. Not adopted: it
   would let anyone with the phone's token cut off the connector. Revocation is a local script
   instead (decision D11).

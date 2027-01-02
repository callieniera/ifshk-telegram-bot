# AGENTS.md

## Non-mechanical rationale

- Cloudflare Pages proxies `/api/*` same-origin via `functions/api/[[path]].ts` with `SameSite=Lax` `HttpOnly` `ifs_token` cookies so Safari ITP does not drop third-party credentials.

# wordalive-signal — rooms for the 리모컨, 찬양팀 화면 and the piano link

A **separate Cloudflare Worker**. The caption relay at the root of this repository (`wordalive-realtime`)
has nothing to do with it: other name, other config, other Durable Object. Protocol: top of `src/index.ts`.

- Deploys by itself on a push to the branch **`signal`** (Workers Builds: production branch `signal`, root
  directory `/signal`, deploy command `npx wrangler deploy`; set up 2026-12-25). No secret is needed.
  Work on it there; a push to `main` is the caption relay's and does not deploy this.
- Check: `GET https://wordalive-signal.<subdomain>.workers.dev/health` → `{"ok":true,...}`.
- Test: `npm ci && npm test` (starts its own local worker).
- Channel names are the credential and are in the request path: keep observability / request logs off.
- When it is down or not deployed the app stays on Supabase Realtime by itself
  (`src/features/remote/transport.ts` in the app repository).

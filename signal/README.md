# wordalive-signal — rooms for the 리모컨, 찬양팀 화면 and the piano link

A **separate Cloudflare Worker**. The caption relay at the root of this repository (`wordalive-realtime`)
has nothing to do with it: other name, other config, other Durable Object. Protocol: top of `src/index.ts`.

- Set up once: Cloudflare → Workers & Pages → Create → Import a repository → this repository, name
  `wordalive-signal`, **Root directory `signal`**, deploy command `npx wrangler deploy`. No secret is needed.
- Check: `GET https://wordalive-signal.<subdomain>.workers.dev/health` → `{"ok":true,...}`.
- Test: `npm ci && npm test` (starts its own local worker).
- Channel names are the credential and are in the request path: keep observability / request logs off.
- When it is down or not deployed the app stays on Supabase Realtime by itself
  (`src/features/remote/transport.ts` in the app repository).
- A push to `main` also rebuilds the caption relay unless its Build watch paths exclude `signal/*`.

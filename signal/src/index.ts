/**
 * wordalive-signal — small two-way channels with a list of who is there: the presenter's 리모컨,
 * the 찬양팀 screens and the piano link. One Durable Object ("Channel") per channel name.
 *
 * It does what a Supabase Realtime channel did for them (broadcast to the others + presence), so the
 * app keeps its messages unchanged. Client: src/features/remote/signal.ts in the app repository.
 *
 * GET /ch/<name>?k=<presence key>&c=<connection id>   (WebSocket)
 *   A channel name is 128 bits of a hash of a secret; knowing it is the credential, exactly as on
 *   Supabase. Names of any other shape are refused, and names are never logged.
 *
 * Text frames, client → room:
 *   {"t":"m",...}            forwarded to every OTHER socket exactly as it came
 *   {"t":"p","m":meta|null}  our presence meta (null = not listed)
 *   ping                     answered `pong` by the runtime, without waking the object
 * room → client:
 *   {"t":"hello","p":{key:[meta]},"n":sockets}   on connect
 *   {"t":"d","k":key,"m":[metas],"n":sockets}    the key's list changed ([] = gone);  "k":null = only n changed
 *
 * All state lives in the sockets' attachments, so the object can hibernate at any moment and nothing
 * is ever stored.
 */
import { DurableObject } from "cloudflare:workers";

export interface Env {
  CHANNELS: DurableObjectNamespace<Channel>;
  /** Comma-separated; empty = allow all. */
  ALLOWED_ORIGINS?: string;
  /** Tests only: how often sockets are checked / how long one may be silent (ms). */
  SWEEP_MS?: string;
  STALE_MS?: string;
}

export const NAME_RE = /^wa-(rmt-[sil]|team|pl)-[0-9a-f]{32}$/;
const KEY_RE = /^[A-Za-z0-9_:.-]{1,80}$/;
const MAX_SOCKETS = 200;
const MAX_FRAME = 1_000_000;
const MAX_META = 8_000;
/** Frames per second one socket may send, and the burst above it. */
const RATE = 100;
const BURST = 400;

type Att = { k: string; c: string; m: Record<string, unknown> | null; at: number };

function originAllowed(list: string | undefined, origin: string, self: string): boolean {
  const allowed = (list ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!allowed.length || !origin || origin === self) return true;
  return allowed.some((a) => origin === a || (a.startsWith("*.") && origin.startsWith("https://") && origin.endsWith(a.slice(1))));
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/health") return Response.json({ ok: true, service: "wordalive-signal", v: 1 });
    const name = /^\/ch\/([^/]+)$/.exec(url.pathname)?.[1];
    if (!name) return new Response("not found", { status: 404 });
    if (!NAME_RE.test(name)) return new Response("bad channel", { status: 400 });
    if (!KEY_RE.test(url.searchParams.get("k") ?? "") || !KEY_RE.test(url.searchParams.get("c") ?? ""))
      return new Response("bad key", { status: 400 });
    if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("expected websocket", { status: 426 });
    if (!originAllowed(env.ALLOWED_ORIGINS, req.headers.get("Origin") ?? "", url.origin)) return new Response("origin not allowed", { status: 403 });
    return env.CHANNELS.getByName(name).fetch(req);
  },
} satisfies ExportedHandler<Env>;

export class Channel extends DurableObject<Env> {
  private bucket = new WeakMap<WebSocket, { n: number; at: number }>();
  private sweepMs: number;
  private staleMs: number;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sweepMs = Number(env.SWEEP_MS) || 60_000;
    this.staleMs = Number(env.STALE_MS) || 100_000;
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(req: Request): Promise<Response> {
    const q = new URL(req.url).searchParams;
    const k = q.get("k")!;
    const c = q.get("c")!;
    // The same connection coming back: its old socket is a ghost, and must not look like a second device.
    for (const ws of this.live()) {
      if (att(ws)?.c !== c) continue;
      const m = att(ws)!.m;
      ws.serializeAttachment(null);
      this.close(ws, 4001, "replaced");
      if (m) this.tellKey(k);
    }
    if (this.live().length >= MAX_SOCKETS) return new Response("full", { status: 503 });
    const pair = new WebSocketPair();
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ k, c, m: null, at: Date.now() } satisfies Att);
    const all = this.live();
    const p: Record<string, unknown[]> = {};
    for (const ws of all) {
      const a = att(ws)!;
      if (a.m) (p[a.k] ??= []).push(a.m);
    }
    server.send(JSON.stringify({ t: "hello", p, n: all.length }));
    this.fan(JSON.stringify({ t: "d", k: null, n: all.length }), server);
    // A presenter alone in its room lets the object sleep: no check while nobody else is there.
    if (all.length > 1 && (await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + this.sweepMs);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const a = att(ws);
    if (!a || typeof raw !== "string" || raw.length > MAX_FRAME || !this.allow(ws)) return;
    if (raw.startsWith('{"t":"m"')) {
      this.fan(raw, ws);
      return;
    }
    let f: { t?: unknown; m?: unknown };
    try {
      f = JSON.parse(raw);
    } catch {
      return;
    }
    if (f?.t !== "p") return;
    const m = f.m && typeof f.m === "object" && !Array.isArray(f.m) ? (f.m as Record<string, unknown>) : null;
    if (m && raw.length > MAX_META) return;
    if (JSON.stringify(m) === JSON.stringify(a.m)) return;
    ws.serializeAttachment({ ...a, m } satisfies Att);
    this.tellKey(a.k);
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    this.gone(ws);
  }
  async webSocketError(ws: WebSocket): Promise<void> {
    this.gone(ws);
  }

  /** Sockets whose phone vanished without a goodbye (no ping for STALE_MS) leave the list. */
  async alarm(): Promise<void> {
    const now = Date.now();
    for (const ws of this.live()) {
      const seen = Math.max(att(ws)!.at, this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0);
      if (now - seen <= this.staleMs) continue;
      this.gone(ws);
      this.close(ws, 4002, "silent");
    }
    if (this.live().length > 1) await this.ctx.storage.setAlarm(now + this.sweepMs);
  }

  // ── helpers ──

  /** Open sockets that still belong to someone. */
  private live(): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN && att(ws));
  }
  private gone(ws: WebSocket): void {
    const a = att(ws);
    if (!a) return;
    ws.serializeAttachment(null);
    if (a.m) this.tellKey(a.k);
    else this.fan(JSON.stringify({ t: "d", k: null, n: this.live().length }));
  }
  private tellKey(k: string): void {
    const all = this.live();
    const m = all.map((ws) => att(ws)!).filter((a) => a.k === k && a.m).map((a) => a.m);
    this.fan(JSON.stringify({ t: "d", k, m, n: all.length }));
  }
  private fan(frame: string, except?: WebSocket): void {
    for (const ws of this.live()) {
      if (ws === except) continue;
      try {
        ws.send(frame);
      } catch {
        /* closing */
      }
    }
  }
  private close(ws: WebSocket, code: number, why: string): void {
    try {
      ws.close(code, why);
    } catch {
      /* already closed */
    }
  }
  private allow(ws: WebSocket): boolean {
    const now = Date.now();
    const b = this.bucket.get(ws) ?? { n: BURST, at: now };
    b.n = Math.min(BURST, b.n + ((now - b.at) / 1000) * RATE);
    b.at = now;
    this.bucket.set(ws, b);
    if (b.n < 1) return false;
    b.n -= 1;
    return true;
  }
}

function att(ws: WebSocket): Att | null {
  return (ws.deserializeAttachment() as Att | null) ?? null;
}

/**
 * Deck room — one Durable Object ("Deck") per deck: an owner's working deck (room key `<owner>`) or
 * one of their saved decks (`<owner>.<deckId>`), edited by several people at once. Protocol: docs/presenter-live-sync.md (§2–§5) in the app repository;
 * section numbers below refer to it.
 *
 * Nothing here is shared with the caption rooms (Room / Registry in index.ts): its own class, its
 * own binding (DECKS), its own paths (/deck/…, /deck-diag).
 *
 * All state is in SQLite and in the socket attachments, so the object may hibernate or restart at
 * any moment: a socket only ever sees an op after the transaction that stored it.
 *
 * Never logged: slide text, names, signatures, the secret.
 */
import { DurableObject } from "cloudflare:workers";
import { LiveView, readSub, type LiveSub } from "./liveView";

export interface DeckEnv {
  DECKS: DurableObjectNamespace<Deck>;
  RT_SECRET: string;
  ALLOWED_ORIGINS?: string;
  /** Where the room posts its backup (the app's /api/deck-backup). Empty = no backup (tests only). */
  BACKUP_URL?: string;
  /** Tests only: quiet time before a backup / longest wait / retry unit, in ms (defaults 5000 / 30000 / 5000). */
  DECK_BACKUP_QUIET_MS?: string;
  DECK_BACKUP_MAX_MS?: string;
  DECK_BACKUP_RETRY_MS?: string;
}

type DeckRole = "owner" | "admin" | "editor" | "viewer";
type Json = Record<string, unknown>;
type Stamp = { hash: string; at: number; key?: string };
type Air = { id: string | null; blank: boolean; by: string | null; at: number };
type Op = Json & { o: string; id: string };
type Peer = {
  sid: string;
  uid: string;
  name: string;
  role: DeckRole;
  sel: string | null;
  editing: string | null;
  mode: "edit" | "present";
};
/** What a socket carries through hibernation. */
type Att = Peer & { at: number; exp: number; lv?: LiveSub };
const NO_SUB: LiveSub = { f: null, s: [] };

// ───────────────────────────── limits (§3, §5) ─────────────────────────────

const ROLES: DeckRole[] = ["owner", "admin", "editor", "viewer"];
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** A room: `<owner>` (working deck; any case, as before) or `<owner>.<deckId>` (saved deck; lower case only). */
const OWNER_RE = new RegExp(`^${UUID}$`, "i");
const SAVED_RE = new RegExp(`^${UUID}\\.${UUID}$`);
const SID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const KEY_RE = /^[0-9A-Za-z]*[1-9A-Za-z]$/;
const MAX_OPS = 200;
const MAX_FRAME = 1_000_000;
/** A seed frame may hold one slide larger than MAX_FRAME (it cannot be cut further). */
const MAX_SEED_FRAME = 8_000_000;
/** A whole seed, over all its parts. */
const MAX_SEED_TOTAL = 48_000_000;
const MAX_ITEMS = 500;
const MAX_TITLE = 500;
/** SQLite holds at most 2 MB per value; leave room for the row around it. */
const MAX_VALUE = 1_900_000;
const SNAP_ITEMS = 100;
/** A snap part is also cut by size, so a deck of heavy slides never makes one huge frame. */
const SNAP_CHARS = 900_000;
const LOG_KEEP = 2000;
const LOG_KEEP_CHARS = 32_000_000;
/** More than this to catch up on: the whole document is sent instead. */
const CATCHUP_CHARS = 8_000_000;
const APPLIED_KEEP = 5000;
const PRES_THROTTLE_MS = 100;
/** No ping for this long (clients ping every 25 s, hidden tabs at least once a minute): the socket is dead. */
const STALE_MS = 3 * 60_000;
const SEED_WAIT_MS = 60_000;

const CLOSE_REPLACED = 4000;
const CLOSE_STALE = 4001;
const CLOSE_EXPIRED = 4002;
/** The document was put aside (live sync switched off, or the stored row is newer): start over from the row. */
const CLOSE_RESET = 4003;
/** The deck itself was deleted: nothing to come back to. (4004 is not used; 4008 is taken by the live view.) */
const CLOSE_GONE = 4005;
/** The live view was flooded by this socket (liveView.ts). */
const CLOSE_FLOOD = 4008;

/** Item fields that are not part of `rec` (§2). */
const NOT_REC = new Set(["id", "designSlide", "designSlideOriginal", "designHash", "bakedAt", "bakeKey", "__proto__"]);

// ───────────────────────────── signatures (§3) ─────────────────────────────

const enc = new TextEncoder();

function b64url(buf: ArrayBuffer): string {
  let s = "";
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function hmac(secret: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}
async function sha256hex(body: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", body));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
const nowSec = () => Math.floor(Date.now() / 1000);

/** Same rule as the caption rooms: no Origin (not a browser), this host, or one of ALLOWED_ORIGINS. */
function originAllowed(req: Request, env: DeckEnv, self: string): boolean {
  const allowed = (env.ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const origin = req.headers.get("Origin") ?? "";
  if (!allowed.length || !origin || origin === self) return true;
  return allowed.some((a) => origin === a || (a.startsWith("*.") && origin.endsWith(a.slice(1))));
}

/** x-wa-sig over the body bytes: `<exp>.<b64url(HMAC("deck-http|<owner>|<exp>|<sha256hex(body)>"))>`. */
async function httpSigned(req: Request, env: DeckEnv, owner: string, body: Uint8Array): Promise<boolean> {
  const m = /^(\d{1,12})\.([A-Za-z0-9_-]{43})$/.exec((req.headers.get("x-wa-sig") ?? "").trim());
  if (!m || !env.RT_SECRET) return false;
  const exp = Number(m[1]);
  if (exp < nowSec()) return false;
  return safeEqual(await hmac(env.RT_SECRET, `deck-http|${owner}|${exp}|${await sha256hex(body)}`), m[2]);
}

const json = (status: number, body: unknown) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

// ───────────────────────────── Worker side ─────────────────────────────

/** Every request whose path starts with /deck: credentials are checked here, so a bad one never wakes a room. */
export async function handleDeckRequest(req: Request, env: DeckEnv, url: URL): Promise<Response> {
  if (url.pathname === "/deck-diag") {
    // For the operator after a deploy; no secrets, no document.
    let room = "unreachable";
    try {
      room = await env.DECKS.get(env.DECKS.idFromName("diag:ping")).ping();
    } catch (e) {
      room = "error: " + String(e);
    }
    let backup: string | null = null;
    try {
      backup = env.BACKUP_URL ? new URL(env.BACKUP_URL).host + new URL(env.BACKUP_URL).pathname : null;
    } catch {
      backup = "invalid";
    }
    return json(200, { secretSet: !!env.RT_SECRET, durableObject: room, backup });
  }

  const m = url.pathname.match(/^\/deck\/([^/]+)(?:\/(ops|snapshot|row|gone|recheck))?$/);
  if (!m) return new Response("not found", { status: 404 });
  let signedOwner = "";
  try {
    signedOwner = decodeURIComponent(m[1]);
  } catch {
    /* refused below */
  }
  if (!OWNER_RE.test(signedOwner) && !SAVED_RE.test(signedOwner)) return new Response("bad owner", { status: 400 });
  // The room is keyed by the lower-case id; a signature covers the id as it was sent. (`owner` below = the room key.)
  const owner = signedOwner.toLowerCase();
  const room = env.DECKS.get(env.DECKS.idFromName(owner));

  if (m[2]) {
    const want = m[2] === "snapshot" ? "GET" : "POST";
    if (req.method !== want) return new Response("method not allowed", { status: 405 });
    if (Number(req.headers.get("content-length") ?? 0) > MAX_FRAME) return json(413, { error: "too_big" });
    const body = want === "GET" ? new Uint8Array() : new Uint8Array(await req.arrayBuffer());
    if (body.byteLength > MAX_FRAME) return json(413, { error: "too_big" });
    if (!(await httpSigned(req, env, signedOwner, body))) return json(401, { error: "unauthorized" });
    // The object answers itself (a snapshot is streamed as text, never parsed here).
    return room.fetch(`https://do/${m[2]}?owner=${owner}`, want === "GET" ? undefined : { method: "POST", body });
  }

  if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("expected websocket", { status: 426 });
  if (!originAllowed(req, env, url.origin)) return new Response("origin not allowed", { status: 403 });
  const q = url.searchParams;
  const uid = q.get("uid") ?? "";
  const role = (q.get("role") ?? "") as DeckRole;
  const name = q.get("name") ?? "";
  const sid = q.get("sid") ?? "";
  const exp = Number(q.get("exp") ?? "");
  if (!uid || uid.length > 64 || !ROLES.includes(role) || name.length > 200 || !SID_RE.test(sid)) return new Response("bad request", { status: 400 });
  if (!env.RT_SECRET || !Number.isSafeInteger(exp) || exp < nowSec()) return new Response("unauthorized", { status: 401 });
  const expected = await hmac(env.RT_SECRET, `deck|${signedOwner}|${uid}|${role}|${name}|${exp}`);
  if (!safeEqual(expected, q.get("sig") ?? "")) return new Response("unauthorized", { status: 401 });

  const to = new URL("https://do/connect");
  to.searchParams.set("owner", owner);
  for (const k of ["uid", "role", "name", "sid", "exp", "since"]) {
    const v = q.get(k);
    if (v !== null) to.searchParams.set(k, v);
  }
  return room.fetch(new Request(to, req));
}

// ───────────────────────────── validation (§3) ─────────────────────────────

const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const isId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 64;
const isKey = (v: unknown): v is string => typeof v === "string" && v.length <= 200 && KEY_RE.test(v);
const isKeys = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 100 && v.every((k) => typeof k === "string" && k.length <= 100 && k !== "__proto__");
const isPart = (v: unknown) => v === undefined || v === null || isObj(v);
const isStamp = (v: unknown): boolean =>
  v === undefined ||
  v === null ||
  (isObj(v) &&
    typeof v.hash === "string" &&
    v.hash.length <= 200 &&
    typeof v.at === "number" &&
    (v.key === undefined || (typeof v.key === "string" && v.key.length <= 200)));

function isOp(v: unknown): v is Op {
  if (!isObj(v)) return false;
  if (v.o === "title") return typeof v.v === "string" && v.v.length <= MAX_TITLE;
  if (!isId(v.id)) return false;
  switch (v.o) {
    case "del":
      return true;
    case "pos":
      return isKey(v.pos);
    case "rec":
      return isObj(v.patch);
    case "design":
      return (v.v === null || isObj(v.v)) && (v.keep === undefined || isKeys(v.keep));
    case "words":
      return isObj(v.set) && (v.del === undefined || isKeys(v.del));
    case "orig":
      return v.v === null || isObj(v.v);
    case "stamp":
      return v.v !== undefined && isStamp(v.v);
    case "ins":
      return isItem(v);
    default:
      return false;
  }
}
/** A document row as `ins` and `seed` carry it. */
const isItem = (v: unknown): v is Json & { id: string; pos: string; rec: Json } =>
  isObj(v) && isId(v.id) && isKey(v.pos) && isObj(v.rec) && isPart(v.design) && isPart(v.orig) && isStamp(v.stamp);

/** §2: `rec` never holds the split-off fields, and null = absent. */
function cleanRec(r: Json): Json {
  const out: Json = {};
  for (const k of Object.keys(r)) if (!NOT_REC.has(k) && r[k] !== null && r[k] !== undefined) out[k] = r[k];
  return out;
}
const cleanStamp = (s: Stamp): Stamp => (s.key === undefined ? { hash: s.hash, at: s.at } : { hash: s.hash, at: s.at, key: s.key });

/** Thrown inside a transaction to roll the whole batch back. */
class TooBig extends Error {}
function text(v: unknown): string {
  const s = JSON.stringify(v);
  // Characters first (cheap); bytes only when it could be over.
  if (s.length > MAX_VALUE || (s.length * 3 > MAX_VALUE && enc.encode(s).byteLength > MAX_VALUE)) throw new TooBig("one slide is too large");
  return s;
}

// ───────────────────────────── Deck ─────────────────────────────

type SeedStage = { of: number; title: string; parts: Map<number, unknown[]>; chars: number; timer: ReturnType<typeof setTimeout> };

export class Deck extends DurableObject<DeckEnv> {
  private readonly sql: SqlStorage;
  /** Write-through copy of the `meta` table. */
  private readonly m = new Map<string, string>();
  private presTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Seeds arriving in parts, per tab session. Memory only: an object that restarts has closed its
   * sockets as well, and the tab seeds again; the timer keeps the object from hibernating meanwhile.
   */
  private readonly seeds = new Map<string, SeedStage>();
  private logChars: number | null = null;
  /** Pointers and previews, passed on and never stored (liveView.ts). */
  private readonly live = new LiveView<WebSocket>({
    sockets: () =>
      this.open().map((ws) => {
        const a = ws.deserializeAttachment() as Att;
        return { ws, info: { sid: a.sid, viewer: a.role === "viewer", sub: a.lv ?? NO_SUB } };
      }),
    send: (ws, s) => this.sendRaw(ws, s),
  });

  constructor(ctx: DurableObjectState, env: DeckEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, pos TEXT NOT NULL, rec TEXT NOT NULL, stamp TEXT);
      CREATE TABLE IF NOT EXISTS designs (id TEXT NOT NULL, part TEXT NOT NULL, v TEXT NOT NULL, PRIMARY KEY (id, part));
      CREATE TABLE IF NOT EXISTS oplog (seq INTEGER PRIMARY KEY, n INTEGER NOT NULL, frame TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS applied (n INTEGER PRIMARY KEY AUTOINCREMENT, sid TEXT NOT NULL, cid TEXT NOT NULL, UNIQUE (sid, cid));
    `);
    for (const r of this.sql.exec<{ k: string; v: string }>("SELECT k, v FROM meta")) this.m.set(r.k, r.v);
    // Keepalives never wake the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  ping(): string {
    return "ok";
  }

  // ── meta ──

  private num(k: string): number {
    return Number(this.m.get(k) ?? 0);
  }
  private set(k: string, v: string | number): void {
    const s = String(v);
    if (this.m.get(k) === s) return;
    this.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", k, s);
    this.m.set(k, s);
  }
  /** Run `f` as one transaction; a throw undoes the tables and the cached meta alike. */
  private tx<T>(f: () => T): T {
    const before = new Map(this.m);
    try {
      return this.ctx.storage.transactionSync(f);
    } catch (e) {
      this.m.clear();
      for (const [k, v] of before) this.m.set(k, v);
      this.logChars = null;
      throw e;
    }
  }
  private get seq(): number {
    return this.num("seq");
  }
  private get seeded(): boolean {
    return this.m.get("seeded") === "1";
  }
  private get title(): string {
    return this.m.get("title") ?? "";
  }
  private get air(): Air {
    const s = this.m.get("air");
    return s ? (JSON.parse(s) as Air) : { id: null, blank: false, by: null, at: 0 };
  }

  // ── requests (already authorised by handleDeckRequest) ──

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    this.set("owner", url.searchParams.get("owner") ?? "");
    switch (url.pathname) {
      case "/connect":
        return this.join(url.searchParams);
      case "/ops":
        return this.httpOps(await req.text());
      case "/snapshot":
        return this.httpSnapshot();
      case "/row":
        return this.httpRow(await req.text());
      case "/gone":
        return this.httpGone();
      case "/recheck":
        return this.httpRecheck(await req.text());
    }
    return new Response("not found", { status: 404 });
  }

  private join(q: URLSearchParams): Response {
    const sid = q.get("sid") as string;
    // The same tab session again: its older socket is replaced.
    for (const old of this.ctx.getWebSockets(sid)) this.end(old, CLOSE_REPLACED, "replaced");
    const att: Att = {
      sid,
      uid: q.get("uid") as string,
      name: q.get("name") ?? "",
      role: q.get("role") as DeckRole,
      sel: null,
      editing: null,
      mode: "edit",
      at: Date.now(),
      exp: Number(q.get("exp")),
    };
    const { 0: client, 1: ws } = new WebSocketPair();
    // Told by close code (a refused upgrade tells a browser nothing); never one of the room's sockets.
    const closed = this.m.get("gone") === "1" ? CLOSE_GONE : att.exp < this.num("min_exp") ? CLOSE_EXPIRED : 0;
    if (closed) {
      ws.accept();
      this.end(ws, closed, closed === CLOSE_GONE ? "gone" : "expired");
      return new Response(null, { status: 101, webSocket: client });
    }
    this.ctx.acceptWebSocket(ws, [sid]);
    ws.serializeAttachment(att);

    this.send(ws, { t: "hello", seq: this.seq, you: { sid, uid: att.uid, role: att.role }, peers: this.peers(), air: this.air, lv: 1 });
    if (!this.seeded) this.send(ws, { t: "empty" });
    else if (!this.catchUp(ws, q.get("since"))) this.sendSnap([ws]);
    this.schedulePres();
    // A backup still due (e.g. BACKUP_URL was not set before) is picked up again.
    this.armBackup();
    return new Response(null, { status: 101, webSocket: client });
  }

  /** The batches after `since`, or false when the log does not (or should not) cover them. */
  private catchUp(ws: WebSocket, raw: string | null): boolean {
    if (raw === null || !/^\d{1,15}$/.test(raw)) return false;
    const since = Number(raw);
    const seq = this.seq;
    if (since > seq) return false;
    if (since === seq) return true;
    const r = this.sql
      .exec<{ lo: number | null; n: number | null }>("SELECT MIN(seq) AS lo, SUM(CASE WHEN seq > ? THEN n ELSE 0 END) AS n FROM oplog", since)
      .one();
    if (r.lo === null || since < r.lo - 1 || (r.n ?? 0) > CATCHUP_CHARS) return false;
    for (const e of this.sql.exec<{ frame: string }>("SELECT frame FROM oplog WHERE seq > ? ORDER BY seq", since)) this.sendRaw(ws, e.frame);
    return true;
  }

  // ── sockets ──

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const att = ws.deserializeAttachment() as Att | null;
    if (!att || typeof raw !== "string") return;
    if (raw === "ping") return void this.sendRaw(ws, "pong"); // normally answered without waking
    // The ticket ran out: the tab comes back with a fresh one (its role is looked up again) and resends.
    if (att.exp < nowSec()) return this.end(ws, CLOSE_EXPIRED, "expired");
    if (raw.length > MAX_SEED_FRAME) return this.err(ws, "too_big", "frame too big");
    let f: Json;
    try {
      f = JSON.parse(raw) as Json;
    } catch {
      return this.err(ws, "bad", "not json");
    }
    if (!isObj(f)) return this.err(ws, "bad", "not an object");
    const editor = att.role !== "viewer";
    switch (f.t) {
      case "pres": {
        const next: Att = {
          ...att,
          sel: isId(f.sel) ? f.sel : null,
          editing: isId(f.editing) ? f.editing : null,
          mode: f.mode === "present" ? "present" : "edit",
        };
        if (next.sel === att.sel && next.editing === att.editing && next.mode === att.mode) return;
        ws.serializeAttachment(next);
        return this.schedulePres();
      }
      case "lv-sub": {
        const was = att.lv ?? NO_SUB;
        const next = readSub(f);
        if (was.f === next.f && was.s.join(" ") === next.s.join(" ")) return;
        ws.serializeAttachment({ ...att, lv: next } satisfies Att);
        return this.live.changed(att.sid, was, next);
      }
      case "lv": {
        const r = this.live.message(ws, { sid: att.sid, viewer: !editor, sub: att.lv ?? NO_SUB }, f, raw.length);
        if (r === "flood") this.end(ws, CLOSE_FLOOD, "too many");
        return;
      }
      case "seed":
        if (!editor) return this.err(ws, "role", "viewers cannot seed");
        return this.onSeed(ws, att.sid, f, raw.length);
      case "op":
        return this.onOp(ws, att, f, raw);
      case "air": {
        if (!editor) return this.err(ws, "role", "viewers cannot change on-air");
        const air: Air = { id: isId(f.id) ? f.id : null, blank: f.blank === true, by: att.uid, at: Date.now() };
        this.set("air", JSON.stringify(air));
        return this.broadcast(JSON.stringify({ t: "air", air }));
      }
    }
    this.err(ws, "bad", "unknown frame");
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    const att = ws.deserializeAttachment() as Att | null;
    const sid = att?.sid;
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, "bye");
    } catch {
      /* closed already */
    }
    if (sid && !this.open().some((s) => (s.deserializeAttachment() as Att).sid === sid)) {
      this.dropStage(sid);
      if (att.lv) this.live.changed(sid, att.lv, null);
    }
    this.schedulePres();
  }
  async webSocketError(): Promise<void> {
    this.schedulePres();
  }

  /** Sockets that can still be written to. */
  private open(): WebSocket[] {
    return this.ctx.getWebSockets().filter((s) => s.readyState === WebSocket.OPEN);
  }
  private end(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason);
    } catch {
      /* gone */
    }
  }
  private sendRaw(ws: WebSocket, s: string): void {
    try {
      ws.send(s);
    } catch {
      /* closing: the tab reconnects and catches up */
    }
  }
  private send(ws: WebSocket, f: unknown): void {
    this.sendRaw(ws, JSON.stringify(f));
  }
  private broadcast(s: string): void {
    for (const ws of this.open()) this.sendRaw(ws, s);
  }
  private err(ws: WebSocket, code: "role" | "bad" | "too_big" | "unseeded", msg: string, cid?: string): void {
    this.send(ws, cid === undefined ? { t: "err", code, msg } : { t: "err", cid, code, msg });
  }

  // ── presence ──

  /** Everyone here, in the order they joined (the app gives colours by it). */
  private peers(): Peer[] {
    const list = this.open().map((s) => s.deserializeAttachment() as Att);
    list.sort((a, b) => a.at - b.at || (a.sid < b.sid ? -1 : 1));
    return list.map(({ sid, uid, name, role, sel, editing, mode }) => ({ sid, uid, name, role, sel, editing, mode }));
  }
  private schedulePres(): void {
    if (this.presTimer) return;
    this.presTimer = setTimeout(() => {
      this.presTimer = null;
      const now = Date.now();
      for (const ws of this.open()) {
        const att = ws.deserializeAttachment() as Att;
        const seen = Math.max(att.at, this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0);
        if (att.exp * 1000 < now) this.end(ws, CLOSE_EXPIRED, "expired");
        else if (now - seen > STALE_MS) this.end(ws, CLOSE_STALE, "no ping");
      }
      this.broadcast(JSON.stringify({ t: "pres", peers: this.peers() }));
    }, PRES_THROTTLE_MS);
  }

  // ── seed (§3) ──

  private dropStage(sid: string): void {
    const s = this.seeds.get(sid);
    if (s) clearTimeout(s.timer);
    this.seeds.delete(sid);
  }

  /** One frame, or part i of n: the document exists only once every part is here, in one transaction. */
  private onSeed(ws: WebSocket, sid: string, f: Json, chars: number): void {
    if (this.seeded) {
      this.dropStage(sid);
      return this.err(ws, "bad", "already seeded");
    }
    const of = f.of === undefined ? 1 : Number(f.of);
    const part = f.part === undefined ? 1 : Number(f.part);
    if (!Array.isArray(f.items) || !Number.isInteger(of) || !Number.isInteger(part) || of < 1 || of > MAX_ITEMS || part < 1 || part > of)
      return this.err(ws, "bad", "seed");
    if (!f.items.every(isItem)) {
      this.dropStage(sid);
      return this.err(ws, "bad", "seed item");
    }
    if (part === 1) this.dropStage(sid);
    let st = this.seeds.get(sid);
    if (st) clearTimeout(st.timer);
    else if (part !== 1) return this.err(ws, "bad", "seed part out of order");
    st = {
      of,
      title: typeof f.title === "string" ? f.title.slice(0, MAX_TITLE) : (st?.title ?? ""),
      parts: st?.parts ?? new Map(),
      chars: (st?.chars ?? 0) + chars,
      timer: setTimeout(() => this.seeds.delete(sid), SEED_WAIT_MS),
    };
    st.parts.set(part, f.items);
    this.seeds.set(sid, st);
    if (st.chars > MAX_SEED_TOTAL) {
      this.dropStage(sid);
      return this.err(ws, "too_big", "deck too big");
    }
    if (st.parts.size < of) return;
    this.dropStage(sid);
    const items = [...st.parts.entries()].sort((a, b) => a[0] - b[0]).flatMap(([, v]) => v) as (Json & { id: string; pos: string; rec: Json })[];
    const title = st.title;
    try {
      this.tx(() => {
        this.clearDoc();
        for (const it of items) this.putItem(it);
        if (this.count() > MAX_ITEMS) throw new TooBig(`more than ${MAX_ITEMS} items`);
        this.set("title", title);
        this.set("seeded", "1");
        this.set("seq", this.seq + 1);
        this.markDirty();
      });
    } catch (e) {
      if (e instanceof TooBig) return this.err(ws, "too_big", e.message);
      throw e;
    }
    this.sendSnap(this.open());
    this.armBackup();
  }

  // ── ops (§3) ──

  private onOp(ws: WebSocket, att: Att, f: Json, raw: string): void {
    const cid = typeof f.cid === "string" ? f.cid : undefined;
    if (att.role === "viewer") return this.err(ws, "role", "viewers cannot edit", cid);
    if (!this.seeded) return this.err(ws, "unseeded", "no document", cid);
    if (!cid || cid.length > 64) return this.err(ws, "bad", "cid", cid?.slice(0, 64));
    if (!Array.isArray(f.ops)) return this.err(ws, "bad", "ops", cid);
    if (f.ops.length > MAX_OPS || raw.length > MAX_FRAME || (raw.length * 3 > MAX_FRAME && enc.encode(raw).byteLength > MAX_FRAME))
      return this.err(ws, "too_big", "batch too big", cid);
    if (!f.ops.every(isOp)) return this.err(ws, "bad", "op", cid);
    const seen = this.sql.exec("SELECT 1 FROM applied WHERE sid = ? AND cid = ?", att.sid, cid).toArray().length > 0;
    if (seen) return this.send(ws, { t: "ops", seq: this.seq, sid: att.sid, cid, ops: [], dup: true });
    const r = this.applyBatch(f.ops as Op[], att.sid, cid, true);
    if (r.error !== undefined) return this.err(ws, "too_big", r.error, cid);
    if (r.applied === 0) this.send(ws, { t: "ops", seq: this.seq, sid: att.sid, cid, ops: [] });
  }

  /** Apply, store, then broadcast what applied. Nothing applied = no seq, no broadcast (the caller acks). */
  private applyBatch(ops: Op[], sid: string, cid: string, remember: boolean): { applied: number; error?: undefined } | { applied: 0; error: string } {
    let frame: string | null = null;
    const done: Op[] = [];
    try {
      this.tx(() => {
        for (const op of ops) if (this.applyOp(op)) done.push(op);
        if (this.count() > MAX_ITEMS) throw new TooBig(`more than ${MAX_ITEMS} items`);
        if (remember) {
          const n = this.sql.exec<{ n: number }>("INSERT INTO applied (sid, cid) VALUES (?, ?) RETURNING n", sid, cid).one().n;
          this.sql.exec("DELETE FROM applied WHERE n <= ?", n - APPLIED_KEEP);
        }
        if (!done.length) return;
        const seq = this.seq + 1;
        this.set("seq", seq);
        frame = text({ t: "ops", seq, sid, cid, ops: done });
        this.log(seq, frame);
        this.markDirty();
      });
    } catch (e) {
      if (e instanceof TooBig) return { applied: 0, error: e.message };
      throw e;
    }
    if (frame !== null) {
      this.broadcast(frame);
      this.armBackup();
    }
    return { applied: done.length };
  }

  private applyOp(op: Op): boolean {
    const sql = this.sql;
    switch (op.o) {
      case "title":
        this.set("title", op.v as string);
        return true;
      case "ins":
        this.putItem(op as never);
        return true;
      case "del": {
        const hit = sql.exec("DELETE FROM items WHERE id = ? RETURNING id", op.id).toArray().length > 0;
        if (hit) sql.exec("DELETE FROM designs WHERE id = ?", op.id);
        return hit;
      }
      case "pos":
        return sql.exec("UPDATE items SET pos = ? WHERE id = ? RETURNING id", op.pos as string, op.id).toArray().length > 0;
      case "rec": {
        const row = sql.exec<{ rec: string }>("SELECT rec FROM items WHERE id = ?", op.id).toArray()[0];
        if (!row) return false;
        const rec = JSON.parse(row.rec) as Json;
        for (const [k, v] of Object.entries(op.patch as Json)) {
          if (NOT_REC.has(k)) continue;
          if (v === null) delete rec[k];
          else rec[k] = v;
        }
        sql.exec("UPDATE items SET rec = ? WHERE id = ?", text(rec), op.id);
        return true;
      }
      case "stamp": {
        const s = op.v === null ? null : text(cleanStamp(op.v as Stamp));
        return sql.exec("UPDATE items SET stamp = ? WHERE id = ? RETURNING id", s, op.id).toArray().length > 0;
      }
      case "words": {
        // Single fields of the design (someone else may have changed the others); no design = nothing to set them in.
        const cur = this.part(op.id, "design");
        if (!cur) return false;
        for (const [k, v] of Object.entries(op.set as Json)) if (k !== "__proto__") cur[k] = v;
        for (const k of (op.del as string[] | undefined) ?? []) delete cur[k];
        this.putPart(op.id, "design", cur);
        return true;
      }
      case "design":
      case "orig": {
        // Delete wins: a set to an id that is not there is dropped.
        if (!sql.exec("SELECT 1 FROM items WHERE id = ?", op.id).toArray().length) return false;
        let v = op.v as Json | null;
        const keep = op.o === "design" ? (op.keep as string[] | undefined) : undefined;
        const cur = v && keep?.length ? this.part(op.id, "design") : null;
        if (v && cur) {
          v = { ...v };
          for (const k of keep ?? []) {
            if (Object.hasOwn(cur, k)) v[k] = cur[k];
            else delete v[k];
          }
        }
        this.putPart(op.id, op.o, v);
        return true;
      }
    }
    return false;
  }

  private putItem(it: Json & { id: string; pos: string; rec: Json }): void {
    this.sql.exec(
      "INSERT INTO items (id, pos, rec, stamp) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET pos = excluded.pos, rec = excluded.rec, stamp = excluded.stamp",
      it.id,
      it.pos,
      text(cleanRec(it.rec)),
      it.stamp ? text(cleanStamp(it.stamp as Stamp)) : null,
    );
    this.putPart(it.id, "design", it.design);
    this.putPart(it.id, "orig", it.orig);
  }
  private part(id: string, part: "design" | "orig"): Json | null {
    const r = this.sql.exec<{ v: string }>("SELECT v FROM designs WHERE id = ? AND part = ?", id, part).toArray()[0];
    return r ? (JSON.parse(r.v) as Json) : null;
  }
  private putPart(id: string, part: "design" | "orig", v: unknown): void {
    if (v === null || v === undefined) this.sql.exec("DELETE FROM designs WHERE id = ? AND part = ?", id, part);
    else
      this.sql.exec(
        "INSERT INTO designs (id, part, v) VALUES (?, ?, ?) ON CONFLICT (id, part) DO UPDATE SET v = excluded.v",
        id,
        part,
        text(v),
      );
  }
  private count(): number {
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM items").one().n;
  }

  private log(seq: number, frame: string): void {
    this.logChars ??= this.sql.exec<{ n: number }>("SELECT COALESCE(SUM(n), 0) AS n FROM oplog").one().n;
    this.sql.exec("INSERT INTO oplog (seq, n, frame) VALUES (?, ?, ?)", seq, frame.length, frame);
    this.logChars += frame.length;
    for (const r of this.sql.exec<{ n: number }>("DELETE FROM oplog WHERE seq <= ? RETURNING n", seq - LOG_KEEP).toArray()) this.logChars -= r.n;
    while (this.logChars > LOG_KEEP_CHARS) {
      const r = this.sql.exec<{ n: number }>("DELETE FROM oplog WHERE seq = (SELECT MIN(seq) FROM oplog) AND seq < ? RETURNING n", seq).toArray()[0];
      if (!r) break;
      this.logChars -= r.n;
    }
  }

  private clearDoc(): void {
    this.sql.exec("DELETE FROM items");
    this.sql.exec("DELETE FROM designs");
    this.sql.exec("DELETE FROM oplog");
    this.logChars = 0;
  }

  // ── snapshot ──

  /** Ids of the items in deck order (position, then id: §5), cut into frames by count and size. */
  private plan(): string[][] {
    const out: string[][] = [];
    let cur: string[] = [];
    let chars = 0;
    for (const r of this.sql.exec<{ id: string; n: number }>(
      `SELECT i.id AS id, LENGTH(i.rec) + COALESCE((SELECT SUM(LENGTH(d.v)) FROM designs d WHERE d.id = i.id), 0) AS n
         FROM items i ORDER BY i.pos, i.id`,
    )) {
      if (cur.length && (cur.length >= SNAP_ITEMS || chars + r.n > SNAP_CHARS)) {
        out.push(cur);
        cur = [];
        chars = 0;
      }
      cur.push(r.id);
      chars += r.n;
    }
    if (cur.length || !out.length) out.push(cur);
    return out;
  }
  private row(id: string): { id: string; pos: string; rec: string; stamp: string | null; design: string | null; orig: string | null } {
    return this.sql
      .exec<{ id: string; pos: string; rec: string; stamp: string | null; design: string | null; orig: string | null }>(
        `SELECT i.id, i.pos, i.rec, i.stamp,
                (SELECT v FROM designs WHERE id = i.id AND part = 'design') AS design,
                (SELECT v FROM designs WHERE id = i.id AND part = 'orig') AS orig
           FROM items i WHERE i.id = ?`,
        id,
      )
      .one();
  }
  /** The stored JSON texts go out as they are, never parsed. */
  private itemText(id: string): string {
    const r = this.row(id);
    return `{"id":${JSON.stringify(r.id)},"pos":"${r.pos}","rec":${r.rec},"design":${r.design ?? "null"},"orig":${r.orig ?? "null"},"stamp":${r.stamp ?? "null"}}`;
  }
  private sendSnap(to: WebSocket[]): void {
    const parts = this.plan();
    parts.forEach((ids, i) => {
      const split = parts.length > 1 ? `"part":${i + 1},"of":${parts.length},` : "";
      const s = `{"t":"snap",${split}"seq":${this.seq},"title":${JSON.stringify(this.title)},"items":[${ids.map((id) => this.itemText(id)).join(",")}]}`;
      for (const ws of to) this.sendRaw(ws, s);
    });
  }

  // ── HTTP (§3) ──

  private httpOps(body: string): Response {
    if (!this.seeded) return json(409, { error: "unseeded" });
    let b: { ops?: unknown };
    try {
      b = JSON.parse(body) as { ops?: unknown };
    } catch {
      return json(400, { error: "bad" });
    }
    if (!isObj(b) || !Array.isArray(b.ops)) return json(400, { error: "bad" });
    if (b.ops.length > MAX_OPS) return json(413, { error: "too_big" });
    if (!b.ops.every(isOp)) return json(400, { error: "bad" });
    const cid = `http-${crypto.randomUUID()}`;
    const r = this.applyBatch(b.ops as Op[], "server", cid, false);
    if (r.error !== undefined) return json(413, { error: "too_big" });
    return json(200, { seq: this.seq, cid, applied: r.applied });
  }

  private httpSnapshot(): Response {
    if (!this.seeded) return json(409, { error: "unseeded" });
    const items = this.plan().flat().map((id) => this.itemText(id));
    return new Response(`{"seq":${this.seq},"title":${JSON.stringify(this.title)},"items":[${items.join(",")}],"air":${JSON.stringify(this.air)}}`, {
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  }

  /**
   * POST /deck/<room>/row {"rowAt": updated_at of the deck's row}: the app asks before it hands
   * out a ticket. Everything here is backed up and yet the row is newer than that backup = the deck
   * was saved the old way since (live sync was off for a while): the row is right, so this copy is
   * put aside and the first tab seeds from the row.
   */
  private httpRow(body: string): Response {
    let rowAt = NaN;
    try {
      rowAt = Date.parse(String((JSON.parse(body) as { rowAt?: unknown }).rowAt));
    } catch {
      return json(400, { error: "bad" });
    }
    // The app has just read the row: the deck is there.
    if (!Number.isNaN(rowAt)) this.set("gone", "0");
    const backedAt = Date.parse(this.m.get("backed_at") ?? "");
    const stale = this.seeded && this.num("backed") === this.seq && rowAt > backedAt;
    if (stale) this.reset();
    return json(200, { seeded: this.seeded, reset: stale });
  }

  /** POST /deck/<room>/gone: the deck was deleted. `open` = tabs that had it open (they may still want a copy). */
  private httpGone(): Response {
    const open = this.open().length;
    this.reset(true);
    return json(200, { open });
  }

  /**
   * POST /deck/<room>/recheck {"minExp"}: who may edit this deck changed. Tickets handed out before
   * (exp < minExp) are over: those tabs come back with a new one, whose role is looked up again, and
   * resend what was not acked.
   */
  private httpRecheck(body: string): Response {
    let minExp = 0;
    try {
      minExp = Number((JSON.parse(body) as { minExp?: unknown }).minExp);
    } catch {
      /* refused below */
    }
    if (!Number.isSafeInteger(minExp) || minExp <= 0 || minExp > nowSec() + 7 * 86_400) return json(400, { error: "bad" });
    this.set("min_exp", Math.max(this.num("min_exp"), minExp));
    let closed = 0;
    for (const ws of this.open()) {
      if ((ws.deserializeAttachment() as Att).exp >= minExp) continue;
      this.end(ws, CLOSE_EXPIRED, "expired");
      closed++;
    }
    return json(200, { closed });
  }

  /** Put the document aside. `seq` goes on counting, so no old `since` can match the next one. */
  private reset(gone = false): void {
    this.tx(() => {
      if (gone) this.set("gone", "1");
      this.clearDoc();
      this.set("title", "");
      this.set("seeded", "0");
      this.set("air", "");
      this.set("backed", this.seq);
      this.set("backed_at", "");
      this.set("dirty_at", 0);
    });
    for (const ws of this.open()) this.end(ws, gone ? CLOSE_GONE : CLOSE_RESET, gone ? "gone" : "reset");
  }

  // ── backup (§3) ──

  private ms(v: string | undefined, dflt: number): number {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : dflt;
  }
  private get quiet(): number {
    return this.ms(this.env.DECK_BACKUP_QUIET_MS, 5000);
  }
  /** Inside the transaction of the change itself. */
  private markDirty(): void {
    const now = Date.now();
    if (!this.num("dirty_at")) this.set("dirty_at", now);
    this.set("last_at", now);
  }
  /** When the backup is due: `quiet` after the latest change, at most 30 s after the first unsaved one. */
  private due(): number {
    return Math.min(this.num("last_at") + this.quiet, this.num("dirty_at") + this.ms(this.env.DECK_BACKUP_MAX_MS, 30_000));
  }
  /** An alarm that is set stays (it looks at `due` itself), so a burst of edits does not rewrite it each time. */
  private armBackup(): void {
    if (!this.env.BACKUP_URL || !this.seeded || this.num("backed") === this.seq) return;
    this.ctx.waitUntil(
      (async () => {
        if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Math.max(Date.now(), this.due()));
      })(),
    );
  }

  /** One alarm at a time = at most one backup in flight. Never throws (the runtime's own retries would overlap ours). */
  async alarm(): Promise<void> {
    const url = this.env.BACKUP_URL;
    if (!url || !this.seeded || this.num("backed") === this.seq) return;
    const wait = this.due() - Date.now();
    if (wait > 20) return this.ctx.storage.setAlarm(Date.now() + wait);

    const seq = this.seq;
    const startedAt = Date.now();
    let status = 0;
    let updatedAt = "";
    let off = false;
    let gone = false;
    try {
      const owner = this.m.get("owner") ?? "";
      const exp = nowSec() + 300;
      const res = await fetch(url, {
        method: "POST",
        // A redirect would turn the POST into a GET and look like a success.
        redirect: "manual",
        headers: {
          "content-type": "application/json",
          "x-wa-sig": `${exp}.${await hmac(this.env.RT_SECRET, `deck-backup|${owner}|${seq}|${exp}`)}`,
        },
        body: this.backupBody(owner, seq),
        signal: AbortSignal.timeout(20_000),
      });
      status = res.status;
      const b = (await res.json().catch(() => null)) as { ok?: unknown; error?: unknown; updatedAt?: unknown } | null;
      // Any page of the app answers 200 with HTML when the route is missing: only its own answer counts.
      if (status === 200 && b?.ok !== true) status = 0;
      if (typeof b?.updatedAt === "string") updatedAt = b.updatedAt;
      off = status === 409 && b?.error === "switch_off";
      gone = status === 410 && b?.error === "gone";
    } catch {
      status = 0;
    }

    if (off) {
      // Live sync was switched off for this account: the row belongs to the ordinary save again.
      console.log("deck backup: switched off, room put aside");
      return this.reset();
    }
    if (gone) {
      console.log("deck backup: deck deleted, room put aside");
      return this.reset(true);
    }
    if (status === 200) {
      this.tx(() => {
        this.set("backed", seq);
        if (updatedAt) this.set("backed_at", updatedAt);
        this.set("tries", 0);
        // Changes that came in while this one was on its way start their own wait.
        this.set("dirty_at", this.seq === seq ? 0 : startedAt);
      });
      if (this.seq !== seq) await this.ctx.storage.setAlarm(Math.max(Date.now(), this.due()));
      return;
    }
    const tries = this.num("tries") + 1;
    this.set("tries", tries);
    console.log(`deck backup failed: status ${status}, try ${tries}`);
    const unit = this.ms(this.env.DECK_BACKUP_RETRY_MS, 5000);
    await this.ctx.storage.setAlarm(Date.now() + Math.min(unit * 12, unit * 2 ** Math.min(tries - 1, 4)));
  }

  /** The DeckItems in order, exactly the app's fromDocItem: absent parts left out, never null. */
  private backupBody(room: string, seq: number): string {
    const [owner, deckId] = room.split(".");
    const items = this.plan()
      .flat()
      .map((id) => {
        const r = this.row(id);
        let s = JSON.stringify({ id: r.id, ...(JSON.parse(r.rec) as Json) }).slice(0, -1);
        if (r.design) s += `,"designSlide":${r.design}`;
        if (r.orig) s += `,"designSlideOriginal":${r.orig}`;
        if (r.stamp) {
          const st = JSON.parse(r.stamp) as Stamp;
          if (st.hash !== "") s += `,"designHash":${JSON.stringify(st.hash)}`;
          if (st.at !== 0) s += `,"bakedAt":${JSON.stringify(st.at)}`;
          if (st.key !== undefined) s += `,"bakeKey":${JSON.stringify(st.key)}`;
        }
        return s + "}";
      });
    return `{"ownerId":${JSON.stringify(owner)},${deckId ? `"deckId":${JSON.stringify(deckId)},` : ""}"seq":${seq},"title":${JSON.stringify(this.title)},"items":[${items.join(",")}]}`;
  }
}

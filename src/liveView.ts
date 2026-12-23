/**
 * What the others on a slide are doing right now: pointer, selected boxes, boxes on the move, words
 * being typed (docs/presenter-live-sync.md §7 in the app repository). Passed on, never kept: nothing
 * here touches storage, the op log or the backup, and nothing is sent to a socket that did not ask
 * for that slide. The only state that outlives a moment is each socket's subscription, in its
 * attachment, so the object may hibernate whenever nobody moves.
 */

type Json = Record<string, unknown>;

/** What a tab watches: `f` = the slide it is in (all of it, as it happens), `s` = slides it shows small (a still now and then). */
export type LiveSub = { f: string | null; s: string[] };

export const LV_MAX_SLOW = 8;
/** One whole state (a late joiner), and one change, in characters. Over = dropped. */
export const LV_MAX_FULL = 48_000;
export const LV_MAX_DELTA = 12_000;
const FAST_MS = 33;
const SLOW_MS = 500;
/** Per socket, a token bucket: messages and characters per second, and how much may come at once. */
const RATE = { msgs: 40, burstMsgs: 60, chars: 200_000, burstChars: 150_000 };
/** This many dropped (20 a second are forgiven): not a slow moment but a broken client; its socket is closed. */
const FLOOD = 1000;

const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const isId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 64;
/** Pointer, selection boxes, layers, order, background, words, whole state, end, "too much to show". */
const FIELDS = ["c", "b", "l", "o", "bg", "w", "f", "end", "x"] as const;

export function readSub(f: Json): LiveSub {
  const s = Array.isArray(f.s) ? [...new Set(f.s.filter(isId))].slice(0, LV_MAX_SLOW) : [];
  const fast = isId(f.f) ? f.f : null;
  return { f: fast, s: s.filter((id) => id !== fast) };
}

/** `b` after `a` as one message: the last value wins, per layer field; a whole state or an end replaces what was before it. */
export function mergeLive(a: Json | undefined, b: Json): Json {
  // Applied, then left the slide: "applied" is the one that counts (the preview waits for the saved slide).
  if (a?.end === "applied" && b.end === "away") return a;
  if (!a || b.f || b.end) return b.end && a?.c !== undefined && b.c === undefined && b.end !== "gone" ? { ...b, c: a.c } : b;
  const out: Json = { ...a, ...b };
  if (isObj(a.l) && isObj(b.l)) {
    const l: Json = { ...a.l };
    for (const [id, v] of Object.entries(b.l)) l[id] = isObj(v) && isObj(l[id]) ? { ...(l[id] as Json), ...v } : v;
    out.l = l;
  }
  if (isObj(a.w) && isObj(b.w)) out.w = { ...a.w, ...b.w };
  return out;
}

export type LiveSocket = { sid: string; viewer: boolean; sub: LiveSub };

type Bucket = { msgs: number; chars: number; at: number; dropped: number };
type Lane = { ms: number; last: number; timer: ReturnType<typeof setTimeout> | null; out: Map<string, Json> };

export class LiveView<S extends object> {
  private readonly buckets = new WeakMap<S, Bucket>();
  /** `<f|s> <slide>` → what is waiting to go out, per sender. */
  private readonly lanes = new Map<string, Lane>();

  constructor(
    private readonly o: {
      sockets: () => { ws: S; info: LiveSocket }[];
      send: (ws: S, s: string) => void;
      now?: () => number;
    },
  ) {}

  private now(): number {
    return this.o.now ? this.o.now() : Date.now();
  }

  /** A tab's subscription changed from `was` (null = it just closed when `now` is null too). */
  changed(sid: string, was: LiveSub, now: LiveSub | null): void {
    const before = new Set([was.f, ...was.s].filter(isId));
    const after = new Set(now ? [now.f, ...now.s].filter(isId) : []);
    // It left the slide it was in: its pointer and preview go with it, whatever it managed to say.
    if (was.f && now?.f !== was.f) this.queue(was.f, sid, { end: now ? "away" : "gone" });
    for (const s of new Set([...before, ...after])) {
      const joined = after.has(s) && !before.has(s);
      this.who(s, joined ? sid : null);
    }
  }

  /** Tells everyone IN the slide how many others look at it; with nobody there, they send nothing. */
  private who(slide: string, joined: string | null): void {
    const all = this.o.sockets();
    const inIt = all.filter((x) => x.info.sub.f === slide);
    const small = all.filter((x) => x.info.sub.s.includes(slide));
    for (const { ws, info } of inIt) {
      const f: Json = { t: "lv-who", s: slide, n: inIt.length - 1, w: small.filter((x) => x.info.sid !== info.sid).length };
      // Someone new: they get the whole state once.
      if (joined && joined !== info.sid) f.new = joined;
      this.o.send(ws, JSON.stringify(f));
    }
  }

  /** "drop" = not passed on; "flood" = close this socket. */
  message(ws: S, from: LiveSocket, f: Json, chars: number): "ok" | "drop" | "flood" {
    const b = this.take(ws, chars);
    if (b) return b;
    const slide = f.s;
    if (!isId(slide) || from.sub.f !== slide) return "drop";
    if (chars > (f.f ? LV_MAX_FULL : LV_MAX_DELTA)) return "drop";
    const m: Json = {};
    for (const k of from.viewer ? (["c"] as const) : FIELDS) if (f[k] !== undefined) m[k] = f[k];
    if (!Object.keys(m).length) return "drop";
    if (isId(f.to)) {
      for (const x of this.o.sockets())
        if (x.info.sid === f.to && (x.info.sub.f === slide || x.info.sub.s.includes(slide)))
          this.o.send(x.ws, JSON.stringify({ t: "lv", s: slide, m: [{ ...m, sid: from.sid }] }));
      return "ok";
    }
    this.queue(slide, from.sid, m);
    return "ok";
  }

  private take(ws: S, chars: number): "drop" | "flood" | null {
    const now = this.now();
    let b = this.buckets.get(ws);
    if (!b) this.buckets.set(ws, (b = { msgs: RATE.burstMsgs, chars: RATE.burstChars, at: now, dropped: 0 }));
    const dt = Math.max(0, now - b.at) / 1000;
    b.at = now;
    b.dropped = Math.max(0, b.dropped - dt * 20);
    b.msgs = Math.min(RATE.burstMsgs, b.msgs + dt * RATE.msgs);
    b.chars = Math.min(RATE.burstChars, b.chars + dt * RATE.chars);
    if (b.msgs < 1 || b.chars < chars) return ++b.dropped >= FLOOD ? "flood" : "drop";
    b.msgs -= 1;
    b.chars -= chars;
    return null;
  }

  private queue(slide: string, sid: string, m: Json): void {
    const all = this.o.sockets();
    const wants = { f: false, s: false };
    for (const x of all) {
      if (x.info.sid === sid) continue;
      if (x.info.sub.f === slide) wants.f = true;
      else if (x.info.sub.s.includes(slide)) wants.s = true;
    }
    for (const kind of ["f", "s"] as const) {
      if (!wants[kind]) continue;
      // The small ones show no pointer or selection.
      const part: Json = { ...m };
      if (kind === "s") {
        delete part.c;
        delete part.b;
        if (!Object.keys(part).length) continue;
      }
      const key = `${kind} ${slide}`;
      let lane = this.lanes.get(key);
      if (!lane) this.lanes.set(key, (lane = { ms: kind === "f" ? FAST_MS : SLOW_MS, last: -Infinity, timer: null, out: new Map() }));
      lane.out.set(sid, mergeLive(lane.out.get(sid), part));
      if (lane.timer) continue;
      const wait = lane.last + lane.ms - this.now();
      if (wait <= 0) this.flush(key, kind, slide, lane);
      else {
        const L = lane;
        lane.timer = setTimeout(() => {
          L.timer = null;
          this.flush(key, kind, slide, L);
        }, wait);
      }
    }
  }

  private flush(key: string, kind: "f" | "s", slide: string, lane: Lane): void {
    const out = [...lane.out.entries()].map(([sid, m]) => ({ ...m, sid }));
    lane.out.clear();
    lane.last = this.now();
    const all = this.o.sockets();
    let left = false;
    for (const { ws, info } of all) {
      if (kind === "f" ? info.sub.f !== slide : !info.sub.s.includes(slide)) continue;
      left = true;
      const m = out.filter((x) => x.sid !== info.sid);
      if (m.length) this.o.send(ws, JSON.stringify({ t: "lv", s: slide, m }));
    }
    if (!left) this.lanes.delete(key);
  }
}

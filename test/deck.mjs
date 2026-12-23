// Deck room (src/deck.ts) against a real local worker. Starts its own `wrangler dev` (local mode, a
// throwaway secret and storage folder) and its own backup receiver, and stops both at the end:
//   node --test test/deck.mjs
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

const PORT = Number(process.env.PORT ?? 8797);
const SECRET = "test-secret-not-real";
const HTTP = `http://127.0.0.1:${PORT}`;
const root = path.resolve(import.meta.dirname, "..");
const store = fs.mkdtempSync(path.join(os.tmpdir(), "deck-room-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hmac = (s) => crypto.createHmac("sha256", SECRET).update(s).digest("base64url");
const now = () => Math.floor(Date.now() / 1000);
const until = async (f, what, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) assert.fail(`timed out: ${what}`);
    await sleep(20);
  }
};

// ── backup receiver ──
const backups = [];
let answer = () => [200, { ok: true, updatedAt: new Date().toISOString() }];
const receiver = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = JSON.parse(Buffer.concat(chunks).toString());
    backups.push({ body, sig: req.headers["x-wa-sig"], at: Date.now() });
    const [status, out, headers] = answer(body);
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(typeof out === "string" ? out : JSON.stringify(out));
  });
});
const backupsOf = (owner) => backups.filter((b) => b.body.ownerId === owner);

// ── worker ──
let child;
async function start() {
  const vars = {
    RT_SECRET: SECRET,
    BACKUP_URL: `http://127.0.0.1:${receiver.address().port}/api/deck-backup`,
    DECK_BACKUP_QUIET_MS: "300",
    DECK_BACKUP_MAX_MS: "1200",
    DECK_BACKUP_RETRY_MS: "200",
  };
  child = spawn(
    path.join(root, "node_modules/.bin/wrangler"),
    ["dev", "--local", "--port", String(PORT), "--inspector-port", String(PORT + 1000), "--persist-to", store, "--show-interactive-dev-session=false",
      ...Object.entries(vars).flatMap(([k, v]) => ["--var", `${k}:${v}`])],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"], detached: true, env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" } },
  );
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  await until(async () => (await fetch(`${HTTP}/health`).catch(() => null))?.ok, "worker start", 60_000).catch((e) => {
    console.error(log);
    throw e;
  });
}
async function stop() {
  const c = child;
  const gone = new Promise((r) => c.once("exit", r));
  process.kill(-c.pid, "SIGTERM");
  await gone;
  await until(async () => !(await fetch(`${HTTP}/health`).catch(() => null)), "worker stop");
}
before(async () => {
  await new Promise((r) => receiver.listen(0, "127.0.0.1", r));
  await start();
});
after(async () => {
  await stop().catch(() => {});
  receiver.close();
  fs.rmSync(store, { recursive: true, force: true });
});

// ── client ──
const newOwner = () => crypto.randomUUID();
let nth = 0;
function connect(owner, { uid = `user-${++nth}`, role = "owner", name = "테스트 사용자", sid = `sid_test_${++nth}`, exp = now() + 3600, since, sig, origin } = {}) {
  sig ??= hmac(`deck|${owner}|${uid}|${role}|${name}|${exp}`);
  const q = Object.entries({ uid, role, name, exp, sig, sid, ...(since === undefined ? {} : { since }) }).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/deck/${owner}?${q}`, origin ? { headers: { Origin: origin } } : {});
  const c = { ws, sid, uid, frames: [], status: null, code: null, pongs: 0 };
  ws.on("message", (d) => (d.toString() === "pong" ? c.pongs++ : c.frames.push(JSON.parse(d.toString()))));
  c.ready = new Promise((r) => {
    ws.on("open", () => r(true));
    ws.on("unexpected-response", (_q, res) => ((c.status = res.statusCode), r(false)));
    ws.on("error", () => r(false));
  });
  ws.on("close", (code) => (c.code = code));
  c.send = (f) => ws.send(typeof f === "string" ? f : JSON.stringify(f));
  c.of = (t) => c.frames.filter((f) => f.t === t);
  c.wait = (t, n = 1) => until(() => (c.of(t).length >= n ? c.of(t)[n - 1] : null), `${t} #${n}`);
  c.ack = (cid) => until(() => c.frames.find((f) => (f.t === "ops" || f.t === "err") && f.cid === cid && (f.t === "err" || f.sid === sid)), `ack ${cid}`);
  return c;
}
const item = (id, pos, extra = {}) => ({ id, pos, rec: { kind: "free", label: `Filler ${id}` }, design: null, orig: null, stamp: null, ...extra });
const three = () => [item("a", "A"), item("b", "M", { design: { t: 1 }, stamp: { hash: "h1", at: 5, key: "b-00000001.png" } }), item("c", "Z")];
async function seeded(items = three(), title = "Filler deck") {
  const owner = newOwner();
  const a = connect(owner);
  await a.wait("empty");
  a.send({ t: "seed", title, items });
  await a.wait("snap");
  return { owner, a };
}
async function call(method, owner, what, body, { exp = now() + 300, sig, asOwner = owner } = {}) {
  const text = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
  sig ??= `${exp}.${hmac(`deck-http|${asOwner}|${exp}|${crypto.createHash("sha256").update(text).digest("hex")}`)}`;
  const res = await fetch(`${HTTP}/deck/${owner}/${what}`, { method, headers: { "x-wa-sig": sig }, ...(method === "GET" ? {} : { body: text }) });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const snapshot = async (owner) => (await call("GET", owner, "snapshot")).body;

// ── tests ──
test("caption rooms still answer as before", async () => {
  const room = `owner-${Date.now()}:s`;
  const exp = now() + 3600;
  const open = (q) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/room/${encodeURIComponent(room)}?${new URLSearchParams(q)}`);
    const got = [];
    ws.on("message", (d) => got.push(JSON.parse(d.toString())));
    return { ws, got, ready: new Promise((r) => (ws.on("open", () => r(true)), ws.on("error", () => r(false)))) };
  };
  assert.equal(await open({ role: "host", token: "1.x" }).ready, false);
  const host = open({ role: "host", token: `${exp}.${hmac(`${room}|host|${exp}`)}` });
  const viewer = open({ role: "viewer" });
  assert.ok((await host.ready) && (await viewer.ready));
  host.ws.send(JSON.stringify({ e: "snapshot", p: { n: 1 } }));
  await until(() => viewer.got.find((m) => m.e === "snapshot"), "caption snapshot");
  host.ws.close();
  viewer.ws.close();
});

test("credentials: connect", async () => {
  const owner = newOwner();
  for (const [o, status] of [
    [{ sig: "x".repeat(43) }, 401],
    [{ exp: now() - 5 }, 401],
    [{ role: "stranger" }, 400],
    [{ sid: "short" }, 400],
    [{ origin: "https://evil.example" }, 403],
  ]) {
    const c = connect(owner, o);
    assert.equal(await c.ready, false);
    assert.equal(c.status, status);
  }
  const upgraded = connect(owner, { role: "owner", sig: hmac(`deck|${owner}|u|viewer|n|${now() + 3600}`) });
  assert.equal(await upgraded.ready, false);
  const ok = connect(owner, { origin: "https://wordalive.app" });
  assert.equal(await ok.ready, true);
  const hello = await ok.wait("hello");
  assert.deepEqual(hello.you, { sid: ok.sid, uid: ok.uid, role: "owner" });
  assert.equal(hello.seq, 0);
  assert.equal(hello.peers[0].name, "테스트 사용자");
  assert.deepEqual(hello.air, { id: null, blank: false, by: null, at: 0 });
  assert.equal((await fetch(`${HTTP}/deck/not-an-id`)).status, 400);
  assert.equal((await fetch(`${HTTP}/deck/${owner}`)).status, 426);
  ok.ws.close();
});

test("credentials: HTTP", async () => {
  const { owner, a } = await seeded();
  const body = { ops: [{ o: "title", v: "x" }], by: "u" };
  assert.equal((await call("POST", owner, "ops", body, { sig: "1.x" })).status, 401);
  assert.equal((await call("POST", owner, "ops", body, { exp: now() - 5 })).status, 401);
  assert.equal((await call("POST", owner, "ops", body, { asOwner: newOwner() })).status, 401);
  const good = `${now() + 300}`;
  const other = `${good}.${hmac(`deck-http|${owner}|${good}|${crypto.createHash("sha256").update("{}").digest("hex")}`)}`;
  assert.equal((await call("POST", owner, "ops", body, { sig: other })).status, 401, "signature covers the body");
  assert.equal((await call("GET", owner, "ops")).status, 405);
  const up = owner.toUpperCase();
  assert.equal((await call("GET", up, "snapshot")).status, 200, "an upper-case id is the same room");
  a.ws.close();
});

test("seed, snap, ops echo, since catch-up, dup, nothing-applied ack", async () => {
  const { owner, a } = await seeded();
  const snap = a.of("snap")[0];
  assert.equal(snap.seq, 1);
  assert.equal(snap.part, undefined);
  assert.deepEqual(snap.items, three());
  const b = connect(owner, { role: "editor" });
  await b.wait("snap");
  assert.deepEqual(b.of("snap")[0].items, three());

  a.send({ t: "op", cid: "1", ops: [{ o: "rec", id: "a", patch: { label: "New", extra: { deep: [1] } } }, { o: "design", id: "gone", v: { t: 2 } }] });
  const e = await a.ack("1");
  assert.equal(e.seq, 2);
  assert.equal(e.ops.length, 1, "the set to an unknown id is left out");
  assert.deepEqual((await b.wait("ops")).ops, e.ops);
  a.send({ t: "op", cid: "1", ops: [{ o: "del", id: "a" }] });
  assert.deepEqual(await until(() => a.frames.find((f) => f.dup), "dup"), { t: "ops", seq: 2, sid: a.sid, cid: "1", ops: [], dup: true });
  a.send({ t: "op", cid: "2", ops: [{ o: "del", id: "gone" }] });
  assert.deepEqual(await a.ack("2"), { t: "ops", seq: 2, sid: a.sid, cid: "2", ops: [] });
  a.send({ t: "op", cid: "3", ops: [{ o: "rec", id: "a", patch: { extra: null, designSlide: { no: 1 } } }, { o: "del", id: "b" }, { o: "pos", id: "c", pos: "1" }, { o: "title", v: "T" }] });
  assert.equal((await a.ack("3")).seq, 3);
  await sleep(100);
  assert.equal(b.of("ops").length, 2, "acks of nothing go to the sender alone");
  const s = await snapshot(owner);
  assert.deepEqual(s.items, [item("c", "1"), item("a", "A", { rec: { kind: "free", label: "New" } })]);
  assert.equal(s.title, "T");

  const c = connect(owner, { since: 1 });
  await c.wait("ops", 2);
  assert.deepEqual(c.of("ops").map((f) => f.seq), [2, 3]);
  assert.equal(c.of("snap").length, 0);
  const d = connect(owner, { since: 3 });
  await d.wait("pres");
  assert.equal(d.of("ops").length + d.of("snap").length, 0);
  for (const since of [0, 99]) await connect(owner, { since }).wait("snap");
});

test("one design, two people: words by field, a look keeps the other person's words", async () => {
  const { owner, a } = await seeded([item("a", "A", { design: { presetId: "p1", title: "T", body: ["b"] } }), item("n", "B")]);
  const b = connect(owner, { role: "editor" });
  await b.wait("snap");
  a.send({ t: "op", cid: "w1", ops: [{ o: "words", id: "a", set: { title: "A's" } }] });
  await a.ack("w1");
  b.send({ t: "op", cid: "w2", ops: [{ o: "design", id: "a", v: { presetId: "p2", title: "T", body: ["b"], boxes: [1] }, keep: ["title", "body", "subtitle"] }] });
  await b.ack("w2");
  a.send({ t: "op", cid: "w3", ops: [{ o: "words", id: "a", set: { subtitle: "s" }, del: ["body"] }, { o: "words", id: "n", set: { title: "no design" } }, { o: "words", id: "gone", set: {} }] });
  assert.equal((await a.ack("w3")).ops.length, 1);
  assert.deepEqual((await snapshot(owner)).items[0].design, { presetId: "p2", title: "A's", boxes: [1], subtitle: "s" });
  a.send({ t: "op", cid: "w4", ops: [{ o: "words", id: "a", set: [] }] });
  assert.equal((await a.ack("w4")).code, "bad");
});

test("refusals: bad shapes, limits, viewer, unseeded", async () => {
  const { owner, a } = await seeded();
  let n = 0;
  const refused = async (ops, code, from = a) => {
    const cid = `r${++n}`;
    from.send({ t: "op", cid, ops });
    const f = await from.ack(cid);
    assert.equal(f.t, "err", JSON.stringify(ops).slice(0, 80));
    assert.equal(f.code, code);
  };
  await refused([{ o: "pos", id: "a", pos: "A0" }], "bad");
  await refused([{ o: "pos", id: "a", pos: "A".repeat(201) }], "bad");
  await refused([{ o: "design", id: "a", v: [1] }], "bad");
  await refused([{ o: "design", id: "a" }], "bad");
  await refused([{ o: "del", id: "x".repeat(65) }], "bad");
  await refused([{ o: "title", v: "x".repeat(501) }], "bad");
  await refused([{ o: "stamp", id: "a", v: { hash: "h" } }], "bad");
  await refused([{ o: "boom", id: "a" }], "bad");
  await refused(Array.from({ length: 201 }, () => ({ o: "title", v: "x" })), "too_big");
  await refused([{ o: "design", id: "a", v: { s: "가".repeat(340_000) } }], "too_big"); // > 1 MB in UTF-8 only
  // Past 500 slides: the whole batch goes back, title included.
  const many = (from, k) => Array.from({ length: k }, (_, i) => ({ o: "ins", ...item(`m${from + i}`, "a") }));
  for (let i = 0; i < 2; i++) {
    a.send({ t: "op", cid: `many${i}`, ops: many(i * 200, 200) });
    await a.ack(`many${i}`);
  }
  await refused([{ o: "title", v: "never" }, ...many(400, 98)], "too_big");
  const s = await snapshot(owner);
  assert.equal(s.items.length, 403);
  assert.equal(s.title, "Filler deck");
  a.send("not json");
  await until(() => a.frames.some((f) => f.t === "err" && f.msg === "not json"), "not json");

  const v = connect(owner, { role: "viewer" });
  await v.wait("snap");
  await refused([{ o: "del", id: "a" }], "role", v);
  v.send({ t: "air", id: "a", blank: false });
  v.send({ t: "seed", title: "", items: [] });
  await until(() => v.of("err").length === 3 && v.of("err").every((e) => e.code === "role"), "viewer refusals");
  v.send({ t: "pres", sel: "a", editing: null, mode: "present" });
  await until(() => a.of("pres").some((p) => p.peers.some((x) => x.sid === v.sid && x.sel === "a" && x.mode === "present")), "viewer presence");

  const lone = connect(newOwner());
  await lone.wait("empty");
  await refused([{ o: "del", id: "a" }], "unseeded", lone);
  assert.equal((await call("POST", newOwner(), "ops", { ops: [], by: "u" })).status, 409);
  assert.equal((await call("GET", newOwner(), "snapshot")).status, 409);
});

test("a seed in parts exists only when it is whole; two tabs seeding at once make one document", async () => {
  const owner = newOwner();
  const items = Array.from({ length: 6 }, (_, i) => item(`i${i}`, "ABCDEF"[i], { design: { pad: "x".repeat(1000) } }));
  const a = connect(owner);
  const b = connect(owner, { role: "editor" });
  await a.wait("empty");
  await b.wait("empty");
  const part = (c, i) => c.send({ t: "seed", part: i, of: 3, title: "Parts", items: items.slice((i - 1) * 2, i * 2) });
  part(a, 1);
  part(b, 1);
  part(a, 2);
  part(b, 2);
  await sleep(100);
  assert.equal((await call("GET", owner, "snapshot")).status, 409, "half a deck is no deck");
  part(b, 3);
  part(a, 3);
  await a.wait("snap");
  await b.wait("snap");
  const late = await until(() => a.of("err")[0] ?? b.of("err")[0], "the slower tab is told");
  assert.equal(late.msg, "already seeded");
  assert.deepEqual((await snapshot(owner)).items, items);
  assert.equal((await snapshot(owner)).seq, 1);
  // A tab that goes away half-way leaves nothing behind.
  const o2 = newOwner();
  const c = connect(o2);
  await c.wait("empty");
  part(c, 1);
  await sleep(50);
  c.ws.terminate();
  const d = connect(o2);
  await d.wait("empty");
  d.send({ t: "seed", title: "Whole", items: three() });
  await d.wait("snap");
  assert.equal((await snapshot(o2)).items.length, 3);
});

test("a long deck of heavy slides comes in parts under the frame limit", async () => {
  const items = Array.from({ length: 170 }, (_, i) => item(`s${i}`, `B${String(i).padStart(3, "0")}1`, { design: { pad: "y".repeat(i % 20 === 0 ? 400_000 : 3000) }, orig: { pad: "z".repeat(2000) } }));
  const owner = newOwner();
  const a = connect(owner);
  await a.wait("empty");
  const parts = [];
  for (let i = 0; i < items.length; i += 30) parts.push(items.slice(i, i + 30));
  parts.forEach((p, i) => a.send({ t: "seed", part: i + 1, of: parts.length, title: "Long", items: p }));
  await until(() => a.of("snap").length && a.of("snap").length === a.of("snap")[0].of, "all parts");
  const snaps = a.of("snap");
  assert.ok(snaps.length > 2);
  for (const s of snaps) assert.ok(s.items.length <= 100 && JSON.stringify(s).length < 1_400_000);
  assert.deepEqual(snaps.flatMap((s) => s.items), items);
  // A single slide past 1 MB cannot be cut: its seed frame is still taken.
  const o2 = newOwner();
  const b = connect(o2);
  await b.wait("empty");
  b.send({ t: "seed", title: "", items: [item("big", "A", { design: { pad: "q".repeat(1_300_000) } })] });
  assert.equal((await b.wait("snap")).items[0].design.pad.length, 1_300_000);
});

test("presence, on-air, same tab again, ping", async () => {
  const { owner, a } = await seeded();
  const b = connect(owner, { role: "editor", name: "Editor Lee" });
  await b.wait("snap");
  for (let i = 0; i < 20; i++) b.send({ t: "pres", sel: "a", editing: i % 2 ? "a" : null, mode: "edit" });
  await until(() => a.of("pres").at(-1)?.peers.find((p) => p.sid === b.sid)?.editing === "a", "presence");
  assert.ok(a.of("pres").length < 10, "throttled");
  assert.deepEqual(a.of("pres").at(-1).peers.map((p) => p.sid), [a.sid, b.sid], "join order");
  b.send({ t: "air", id: "c", blank: true });
  const air = await a.wait("air");
  assert.equal(air.air.id, "c");
  assert.equal(air.air.by, b.uid);
  assert.deepEqual((await b.wait("air")).air, air.air);
  const b2 = connect(owner, { role: "editor", sid: b.sid });
  assert.deepEqual((await b2.wait("hello")).air, air.air);
  await until(() => b.code === 4000, "older socket replaced");
  await sleep(150);
  assert.equal(a.of("pres").at(-1).peers.filter((p) => p.sid === b.sid).length, 1);
  b2.send("ping");
  await until(() => b2.pongs === 1, "pong");
  b2.ws.close();
  await until(() => a.of("pres").at(-1).peers.length === 1, "left");
});

test("live view: only between tabs in the same slide, capability said, whole state for a late joiner", async () => {
  const { owner, a } = await seeded();
  assert.equal(a.of("hello")[0].lv, 1);
  const b = connect(owner, { role: "editor" });
  await b.wait("snap");
  const lv = (c, s, m) => c.send({ t: "lv", s, ...m });
  a.send({ t: "lv-sub", f: "a" });
  assert.deepEqual(await a.wait("lv-who"), { t: "lv-who", s: "a", n: 0, w: 0 });
  lv(a, "a", { c: [1, 2] });
  b.send({ t: "lv-sub", f: "b" });
  await sleep(150);
  assert.equal(b.of("lv").length, 0, "nobody in another slide hears it");
  b.send({ t: "lv-sub", f: "a" });
  assert.deepEqual(await a.wait("lv-who", 2), { t: "lv-who", s: "a", n: 1, w: 0, new: b.sid });
  lv(a, "a", { f: 1, l: { x: { k: "t", x: 1, t: "Filler" } }, o: ["x"], to: b.sid });
  assert.deepEqual((await b.wait("lv")).m, [{ f: 1, l: { x: { k: "t", x: 1, t: "Filler" } }, o: ["x"], sid: a.sid }]);
  // Many small changes become few frames; the last value wins.
  for (let i = 0; i < 20; i++) lv(a, "a", { c: [i, i], l: { x: { x: i } }, secret: 1 });
  await until(() => b.of("lv").at(-1).m[0].l?.x?.x === 19, "last value");
  assert.ok(b.of("lv").length < 8, `coalesced: ${b.of("lv").length}`);
  assert.equal(JSON.stringify(b.frames).includes("secret"), false);
  assert.equal(a.of("lv").length, 0, "never back to the sender");
  // A slide looked at small: a still now and then, no pointer.
  const c = connect(owner, { role: "editor" });
  await c.wait("snap");
  c.send({ t: "lv-sub", f: null, s: ["a"] });
  await until(() => a.of("lv-who").at(-1).w === 1, "watched small");
  for (let i = 0; i < 12; i++) {
    lv(a, "a", { c: [i, 1], l: { x: { y: i } } });
    await sleep(50);
  }
  await until(() => c.of("lv").at(-1)?.m[0].l.x.y === 11, "still");
  assert.ok(c.of("lv").length <= 3);
  assert.ok(c.of("lv").every((f) => f.m[0].c === undefined));
  // Gone = the preview goes, and nobody watches any more.
  const seq = (await snapshot(owner)).seq;
  a.ws.terminate();
  await until(() => b.of("lv").at(-1).m[0].end === "gone", "gone");
  await until(() => b.of("lv-who").at(-1).n === 0, "alone again");
  assert.equal(seq, 1, "nothing of it was an op");
  assert.ok(!JSON.stringify(backupsOf(owner)).includes("lv"));
});

test("live view: limits — a viewer only points, too big and too many are dropped, a flood is cut off", async () => {
  const { owner, a } = await seeded();
  const v = connect(owner, { role: "viewer" });
  await v.wait("snap");
  for (const c of [a, v]) c.send({ t: "lv-sub", f: "a" });
  await until(() => a.of("lv-who").at(-1)?.n === 1, "both in");
  v.send({ t: "lv", s: "a", c: [5, 5], l: { x: { x: 1 } }, w: { title: "no" } });
  assert.deepEqual((await a.wait("lv")).m, [{ c: [5, 5], sid: v.sid }]);
  a.send({ t: "lv", s: "a", l: { x: { t: "z".repeat(13_000) } } });
  a.send({ t: "lv", s: "b", c: [1, 1] });
  await sleep(100);
  assert.equal(v.of("lv").length, 0);
  a.send({ t: "lv", s: "a", f: 1, l: { x: { t: "z".repeat(13_000) } } });
  await v.wait("lv");
  for (let i = 0; i < 1300; i++) if (a.ws.readyState === 1) a.send({ t: "lv", s: "a", c: [i, 0] });
  await until(() => a.code === 4008, "flood cut off");
  assert.ok(v.of("lv").length < 90, `passed on: ${v.of("lv").length}`);
  assert.equal((await snapshot(owner)).seq, 1);
});

test("a ticket that ran out: closed with 4002 at the next message, nothing applied", async () => {
  const { owner } = await seeded();
  const b = connect(owner, { exp: now() + 2 });
  await b.wait("snap");
  await sleep(3100);
  b.send({ t: "op", cid: "late", ops: [{ o: "del", id: "a" }] });
  await until(() => b.code === 4002, "expired");
  assert.equal((await snapshot(owner)).items.length, 3);
});

test("HTTP ops reach every tab as sid server", async () => {
  const { owner, a } = await seeded();
  const r = await call("POST", owner, "ops", { ops: [{ o: "ins", ...item("z", "a") }], by: "u" });
  assert.equal(r.status, 200);
  assert.equal(r.body.seq, 2);
  assert.equal(r.body.applied, 1);
  assert.match(r.body.cid, /^http-/);
  const f = await a.wait("ops");
  assert.equal(f.sid, "server");
  assert.equal(f.cid, r.body.cid);
  assert.equal((await call("POST", owner, "ops", { ops: [{ o: "nope" }], by: "u" })).status, 400);
  assert.equal((await call("POST", owner, "ops", { ops: Array(201).fill({ o: "title", v: "" }), by: "u" })).status, 413);
});

test("backup: quiet time, coalesced, signed, exact items; failures retried; HTML 200 is no success", async () => {
  const { owner, a } = await seeded([
    item("a", "A", { stamp: { hash: "", at: 0 } }),
    item("b", "M", { design: { t: 1 }, orig: { t: 0 }, stamp: { hash: "h", at: 7, key: "b-0000000h.png" } }),
  ]);
  for (let i = 0; i < 5; i++) a.send({ t: "op", cid: `q${i}`, ops: [{ o: "title", v: `T${i}` }] });
  await a.ack("q4");
  const first = await until(() => backupsOf(owner)[0], "backup");
  assert.equal(backupsOf(owner).length, 1);
  assert.deepEqual(first.body, {
    ownerId: owner,
    seq: 6,
    title: "T4",
    items: [
      { id: "a", kind: "free", label: "Filler a" },
      { id: "b", kind: "free", label: "Filler b", designSlide: { t: 1 }, designSlideOriginal: { t: 0 }, designHash: "h", bakedAt: 7, bakeKey: "b-0000000h.png" },
    ],
  });
  const [exp, sig] = first.sig.split(".");
  assert.equal(sig, hmac(`deck-backup|${owner}|6|${exp}`));
  await sleep(700);
  assert.equal(backupsOf(owner).length, 1, "nothing new, nothing sent");
  // Edits that never pause: at most DECK_BACKUP_MAX_MS after the first unsaved one.
  const t0 = Date.now();
  for (let i = 0; i < 12; i++) {
    a.send({ t: "op", cid: `s${i}`, ops: [{ o: "title", v: `S${i}` }] });
    await sleep(150);
  }
  assert.ok(backupsOf(owner)[1].at - t0 < 1700);
  const n = backupsOf(owner).length;
  const answers = [[500, { error: "x" }], [200, "<html>"], [302, "", { location: "/" }]];
  const fine = answer;
  let k = 0;
  answer = (b) => (b.ownerId === owner && k < answers.length ? answers[k++] : fine(b));
  a.send({ t: "op", cid: "f", ops: [{ o: "title", v: "after failures" }] });
  await until(() => k === 3 && backupsOf(owner).at(-1).body.title === "after failures" && backupsOf(owner).length >= n + 4, "retries");
  answer = fine;
});

test("live sync switched off: the room is put aside, tabs are told (4003), the next one seeds anew", async () => {
  const { owner, a } = await seeded();
  const fine = answer;
  answer = (b) => (b.ownerId === owner ? [409, { error: "switch_off" }] : fine(b));
  await until(() => a.code === 4003, "reset");
  answer = fine;
  const b = connect(owner, { since: 1 });
  await b.wait("empty");
  b.send({ t: "seed", title: "Again", items: [item("n", "A")] });
  assert.equal((await b.wait("snap")).seq, 2, "seq goes on");
});

test("row check: a row saved the old way since the last backup wins; anything unsaved in the room is kept", async () => {
  const { owner, a } = await seeded();
  const later = () => new Date(Date.now() + 60_000).toISOString();
  assert.deepEqual((await call("POST", owner, "row", { rowAt: later() })).body, { seeded: true, reset: false }, "not backed up yet");
  await until(() => backupsOf(owner).length, "backup");
  await sleep(100);
  assert.deepEqual((await call("POST", owner, "row", { rowAt: new Date(Date.now() - 60_000).toISOString() })).body, { seeded: true, reset: false });
  assert.deepEqual((await call("POST", owner, "row", { rowAt: null })).body, { seeded: true, reset: false });
  assert.deepEqual((await call("POST", owner, "row", { rowAt: later() })).body, { seeded: false, reset: true });
  await until(() => a.code === 4003, "told");
});

const newSaved = () => `${newOwner()}.${crypto.randomUUID()}`;
const backupsOfRoom = (room) => backups.filter((b) => `${b.body.ownerId}.${b.body.deckId}` === room);
async function seededSaved(items = three()) {
  const room = newSaved();
  const a = connect(room);
  await a.wait("empty");
  a.send({ t: "seed", title: "Filler saved", items });
  await a.wait("snap");
  return { room, a };
}

test("room keys: a working deck or one saved deck, lower case, nothing else", async () => {
  const o = newOwner();
  const d = crypto.randomUUID();
  for (const bad of [`${o}.`, `.${d}`, `${o}.x`, `${o}.${d}.${d}`, `${o}:${d}`, `${o}/${d}`, `${o}.${d.toUpperCase().replace(/^./, "A")}`, `${o} .${d}`, "diag"]) {
    const c = connect(encodeURIComponent(bad));
    assert.equal(await c.ready, false, bad);
    assert.ok([400, 404].includes(c.status), `${bad}: ${c.status}`);
  }
  // A ticket for one room opens no other.
  const exp = now() + 3600;
  const sigFor = (room) => hmac(`deck|${room}|u|owner|n|${exp}`);
  for (const [room, signed] of [[`${o}.${d}`, o], [o, `${o}.${d}`], [`${o}.${crypto.randomUUID()}`, `${o}.${d}`]]) {
    const c = connect(room, { uid: "u", name: "n", exp, sig: sigFor(signed) });
    assert.equal(await c.ready, false);
    assert.equal(c.status, 401);
  }
  assert.equal((await call("GET", `${o}.${d}`, "snapshot", undefined, { asOwner: o })).status, 401);
  assert.equal((await call("GET", `${o}.${d}`, "snapshot")).status, 409);
});

test("a saved deck is its own room; its backup names and signs the deck", async () => {
  const { room, a } = await seededSaved();
  const [o, d] = room.split(".");
  const w = connect(o);
  await w.wait("empty");
  a.send({ t: "op", cid: "s1", ops: [{ o: "title", v: "Renamed" }] });
  await a.ack("s1");
  const b = await until(() => backupsOfRoom(room).at(-1)?.body.title === "Renamed" && backupsOfRoom(room).at(-1), "backup");
  assert.deepEqual(Object.keys(b.body), ["ownerId", "deckId", "seq", "title", "items"]);
  assert.equal(b.body.deckId, d);
  const [exp, sig] = b.sig.split(".");
  assert.equal(sig, hmac(`deck-backup|${room}|${b.body.seq}|${exp}`));
  assert.equal(w.of("ops").length + w.of("snap").length, 0, "the working deck's room heard nothing");
  assert.equal((await snapshot(room)).title, "Renamed");
});

test("the deck was deleted: a backup answered 410 puts the room aside, tabs get 4005, no more tries", async () => {
  const { room, a } = await seededSaved();
  const fine = answer;
  answer = (b) => (`${b.ownerId}.${b.deckId}` === room ? [410, { error: "gone" }] : fine(b));
  await until(() => a.code === 4005, "told");
  const n = backupsOfRoom(room).length;
  await sleep(900);
  assert.equal(backupsOfRoom(room).length, n);
  answer = fine;
  const b = connect(room, { since: 1 });
  await until(() => b.code === 4005, "a late tab is told, too");
  assert.equal(b.frames.length, 0);
  assert.equal((await call("GET", room, "snapshot")).status, 409);
  // The app read a row again: the deck is there after all.
  await call("POST", room, "row", { rowAt: new Date().toISOString() });
  await connect(room).wait("empty");
});

test("an unexpected 410 or 409 is only a failed backup", async () => {
  const { room, a } = await seededSaved();
  const fine = answer;
  let k = 0;
  const odd = [[410, "<html>"], [409, { error: "other" }]];
  answer = (b) => (`${b.ownerId}.${b.deckId}` === room && k < odd.length ? odd[k++] : fine(b));
  await until(() => k === 2 && backupsOfRoom(room).length >= 3, "retried");
  answer = fine;
  assert.equal(a.code, null);
});

test("deleted by the app: /gone tells at once and counts who had it open", async () => {
  const { room, a } = await seededSaved();
  const v = connect(room, { role: "viewer" });
  await v.wait("snap");
  assert.equal((await call("POST", room, "gone", {}, { asOwner: room.split(".")[0] })).status, 401);
  assert.deepEqual((await call("POST", room, "gone", {})).body, { open: 2 });
  // The close frame itself: the local dev proxy may hold the second TCP connection open for some seconds more.
  await until(() => [a, v].every((c) => c.ws._closeCode === 4005), "both told");
});

test("sharing changed: older tickets are over (4002), newer ones stay", async () => {
  const { room, a } = await seededSaved();
  const exp = now() + 3600;
  const fresh = connect(room, { exp: exp + 100 });
  await fresh.wait("snap");
  assert.equal((await call("POST", room, "recheck", { minExp: "x" })).status, 400);
  assert.deepEqual((await call("POST", room, "recheck", { minExp: exp + 50 })).body, { closed: 1 });
  await until(() => a.code === 4002, "closed");
  assert.equal(fresh.code, null);
  const old = connect(room, { exp });
  await until(() => old.code === 4002, "an old ticket does not come back");
  assert.equal(old.frames.length, 0);
});

test("idle long enough to hibernate: roles, presence and dup memory are still there", async () => {
  const { owner, a } = await seeded();
  const v = connect(owner, { role: "viewer" });
  await v.wait("snap");
  a.send({ t: "pres", sel: "a", editing: "a", mode: "edit" });
  a.send({ t: "op", cid: "h1", ops: [{ o: "title", v: "before" }] });
  await a.ack("h1");
  await sleep(13_000);
  v.send({ t: "op", cid: "v", ops: [] });
  assert.equal((await v.ack("v")).code, "role");
  v.send({ t: "pres", sel: "b", editing: null, mode: "edit" });
  const p = await until(() => a.of("pres").at(-1).peers.find((x) => x.sel === "b") && a.of("pres").at(-1), "presence after idle");
  assert.equal(p.peers.find((x) => x.sid === a.sid).editing, "a");
  a.send({ t: "op", cid: "h1", ops: [{ o: "title", v: "again" }] });
  await until(() => a.frames.find((f) => f.dup), "dup after idle");
});

test("restart: document, log, duplicates, on-air and a due backup survive", async () => {
  const { owner, a } = await seeded();
  a.send({ t: "op", cid: "keep", ops: [{ o: "rec", id: "a", patch: { label: "Kept" } }] });
  a.send({ t: "air", id: "a", blank: false });
  await a.ack("keep");
  await a.wait("air");
  const n = backupsOf(owner).length;
  await stop();
  await until(() => a.code !== null, "socket gone");
  await start();
  const b = connect(owner, { sid: a.sid, since: 1 });
  assert.equal((await b.wait("hello")).air.id, "a");
  assert.equal((await b.wait("ops")).ops[0].patch.label, "Kept");
  b.send({ t: "op", cid: "keep", ops: [{ o: "del", id: "a" }] });
  await until(() => b.frames.find((f) => f.dup), "dup after restart");
  await until(() => backupsOf(owner).length > n && backupsOf(owner).at(-1).body.items[0].label === "Kept", "backup after restart");
});

test("diag names the backup target, never the secret", async () => {
  const d = await (await fetch(`${HTTP}/deck-diag`)).text();
  assert.ok(!d.includes(SECRET));
  assert.deepEqual(JSON.parse(d).durableObject, "ok");
});

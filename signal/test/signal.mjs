// The signal rooms against a real local worker (`wrangler dev`, local mode): node --test test/signal.mjs
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

const PORT = Number(process.env.PORT ?? 8811);
const root = path.resolve(import.meta.dirname, "..");
const store = fs.mkdtempSync(path.join(os.tmpdir(), "signal-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, what, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) assert.fail(`timed out: ${what}`);
    await sleep(20);
  }
};
const room = (kind = "rmt-s") => `wa-${kind}-${crypto.randomBytes(16).toString("hex")}`;

let child;
before(async () => {
  child = spawn(
    path.join(root, "node_modules/.bin/wrangler"),
    ["dev", "--local", "--port", String(PORT), "--inspector-port", String(PORT + 1000), "--persist-to", store, "--show-interactive-dev-session=false", "--var", "SWEEP_MS:400", "--var", "STALE_MS:1500"],
    { cwd: root, stdio: "ignore", env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" }, detached: true },
  );
  await until(async () => (await fetch(`http://127.0.0.1:${PORT}/health`).catch(() => null))?.ok, "worker up", 60_000);
}, { timeout: 70_000 });
after(async () => {
  for (const sig of ["SIGTERM", "SIGKILL"]) {
    try {
      process.kill(-child.pid, sig);
    } catch {}
    await sleep(500);
  }
  fs.rmSync(store, { recursive: true, force: true });
});

function join(name, k, { c = crypto.randomUUID(), origin = "https://wordalive.app", ping = true } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ch/${name}?k=${encodeURIComponent(k)}&c=${c}`, { origin });
  const s = { ws, c, frames: [], p: {}, n: 0, closed: 0, status: 0 };
  const iv = ping && setInterval(() => ws.readyState === 1 && ws.send("ping"), 300);
  ws.on("message", (d) => {
    const raw = String(d);
    if (raw === "pong") return void (s.pong = true);
    const f = JSON.parse(raw);
    if (f.t === "hello") (s.p = f.p), (s.n = f.n), (s.hello = true);
    else if (f.t === "d") {
      s.n = f.n;
      if (f.k) f.m.length ? (s.p[f.k] = f.m) : delete s.p[f.k];
    } else s.frames.push(raw);
  });
  ws.on("close", (code) => ((s.closed = code), clearInterval(iv)));
  ws.on("unexpected-response", (q, r) => ((s.status = r.statusCode), clearInterval(iv), q.destroy()));
  ws.on("error", () => clearInterval(iv));
  s.up = () => until(() => s.hello, `${k} up`);
  s.track = (m) => ws.send(JSON.stringify({ t: "p", m }));
  s.say = (e, p, i = crypto.randomUUID()) => ws.send(JSON.stringify({ t: "m", i, e, p }));
  s.stop = () => (clearInterval(iv), ws.close());
  return s;
}

test("messages reach every other socket, unchanged and in order; never the sender", async () => {
  const r = room();
  const [a, b, c] = [join(r, "p:1"), join(r, "x"), join(r, "y")];
  await Promise.all([a.up(), b.up(), c.up()]);
  for (let i = 0; i < 50; i++) a.say("st", { i, w: "가" });
  await until(() => b.frames.length === 50 && c.frames.length === 50, "50 each");
  assert.deepEqual(b.frames.map((f) => JSON.parse(f).p.i), [...Array(50).keys()]);
  assert.equal(a.frames.length, 0);
  b.say("cmd", { op: "next" });
  await until(() => a.frames.length === 1 && c.frames.length === 51, "the way back");
  [a, b, c].forEach((s) => s.stop());
});

test("rooms do not hear each other", async () => {
  const [a, b] = [join(room(), "a"), join(room(), "b")];
  await Promise.all([a.up(), b.up()]);
  a.say("x", {});
  await sleep(300);
  assert.equal(b.frames.length, 0);
  a.stop(), b.stop();
});

test("presence: late joiners get the list, changes and leaving are told, count includes the unlisted", async () => {
  const r = room("rmt-i");
  const a = join(r, "p:1");
  await a.up();
  a.track({ title: "one" });
  const b = join(r, "b");
  await b.up();
  await until(() => b.p["p:1"]?.[0].title === "one", "listed");
  assert.equal(b.n, 2);
  await until(() => a.n === 2, "a told of an unlisted socket");
  assert.deepEqual(Object.keys(a.p), ["p:1"]);
  a.track({ title: "two" });
  await until(() => b.p["p:1"]?.[0].title === "two", "changed");
  a.track(null);
  await until(() => !b.p["p:1"], "unlisted");
  a.track({ title: "three" });
  await until(() => b.p["p:1"], "back");
  a.stop();
  await until(() => !b.p["p:1"] && b.n === 1, "left");
  b.stop();
});

test("two devices with one key are both listed", async () => {
  const r = room("team");
  const [a, b, c] = [join(r, "k"), join(r, "k"), join(r, "z")];
  await Promise.all([a.up(), b.up(), c.up()]);
  a.track({ n: 1 }), b.track({ n: 2 });
  await until(() => c.p.k?.length === 2, "two metas");
  a.stop();
  await until(() => c.p.k?.length === 1 && c.p.k[0].n === 2, "one left");
  b.stop(), c.stop();
});

test("the same connection coming back replaces its ghost", async () => {
  const r = room("pl");
  const w = join(r, "w");
  const a = join(r, "a", { c: "conn-1" });
  await Promise.all([w.up(), a.up()]);
  a.track({ role: "piano" });
  await until(() => w.p.a, "listed");
  const a2 = join(r, "a", { c: "conn-1" });
  await a2.up();
  await until(() => a.closed === 4001, "ghost closed");
  a2.track({ role: "piano" });
  await until(() => w.p.a?.length === 1 && w.n === 2, "one of it");
  [a2, w].forEach((s) => s.stop());
});

test("a silent socket is dropped; pinging ones stay", async () => {
  const r = room();
  const live = join(r, "live");
  await live.up();
  const dead = join(r, "dead", { ping: false });
  await dead.up();
  dead.track({ x: 1 });
  await until(() => live.p.dead, "listed");
  await until(() => !live.p.dead && live.n === 1, "dropped", 6000);
  await sleep(1500);
  assert.equal(live.closed, 0);
  assert.ok(live.pong);
  live.stop();
});

test("refused: other names, no key, foreign origins", async () => {
  for (const s of [join("prompter", "k"), join("wa-rmt-s-123", "k"), join(room(), ""), join(room(), "k", { origin: "https://evil.example" }), join(room(), "k", { origin: "http://x.lovable.app" })])
    await until(() => s.status === 400 || s.status === 403 || s.status === 404, "refused");
  const ok = join(room(), "k", { origin: "https://x.lovable.app" });
  await ok.up();
  ok.stop();
});

test("a flood is capped and hurts nobody else", async () => {
  const r = room();
  const [a, b] = [join(r, "a"), join(r, "b")];
  await Promise.all([a.up(), b.up()]);
  for (let i = 0; i < 1500; i++) a.say("x", { i });
  await sleep(1200);
  assert.ok(b.frames.length >= 400 && b.frames.length < 900, `${b.frames.length}`);
  b.say("cmd", {});
  await until(() => a.frames.length === 1, "b still heard");
  a.stop(), b.stop();
});

// SPDX-License-Identifier: AGPL-3.0-only
// wordalive-omr — the Worker in front of the homr container (container/app.py).
//
//   GET  /health        no secret; answered by the Worker alone, never wakes the container
//   GET  /v1/health     secret; wakes the container and returns its own /health
//   POST /v1/read[?page=N]  secret; one page (PNG / JPEG / PDF bytes) -> MusicXML + numbers
//
// The secret header (X-OMR-Secret) is checked here, in constant time, before anything touches the
// container; the container gets the same secret through its env and checks it again.
// Nothing about the content is logged: one line per request with the route, status, bytes and ms.
//
// Container API: the Durable Object Container API (`ctx.container`), as in
// https://developers.cloudflare.com/containers/examples/stateless/ — the older `@cloudflare/containers`
// helper class is deprecated (https://developers.cloudflare.com/containers/guides/migrate-to-durable-object-container-api/).
import { DurableObject } from "cloudflare:workers";

export interface Env {
  OMR: DurableObjectNamespace<OmrContainer>;
  /** Set in the dashboard (Settings > Variables and Secrets, type Secret). At least 16 characters. */
  OMR_HOMR_SECRET?: string;
}

const WORKER_VERSION = "0.1.0";
const SECRET_HEADER = "X-OMR-Secret";
/** container/app.py listens here (its PORT env, default 8080). */
const CONTAINER_PORT = 8080;
/** One named container: at most one runs (the durable_object policy has no max_instances; the cap is here). */
const INSTANCE_NAME = "omr-1";
/** 2 vCPU / 8 GiB / 16 GB disk (https://developers.cloudflare.com/containers/platform/limits/). README: why. */
const INSTANCE_TYPE = "standard-3";
/** wrangler.jsonc containers[0].images.base */
const IMAGE_KEY = "base";
/** Same as the container's OMR_MAX_BYTES (20 MB); bigger bodies are refused here, before the container. */
const MAX_BYTES = 20 * 1024 * 1024;
/** Sleep after this long without a request (memory and disk are billed while the container is awake). */
const SLEEP_AFTER_MS = 5 * 60 * 1000;
/** How long a request waits for a cold container to answer /health before giving up with 503 "starting". */
const READY_TIMEOUT_MS = 60_000;
/** One page: the container's own limit is 90 s (OMR_TIMEOUT_S); the app gives up after 120 s. */
const READ_TIMEOUT_MS = 110_000;

const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };

function json(status: number, body: Record<string, unknown>, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...extra } });
}

/** Route, status, sizes and times only — never names, headers, query values or content. */
function logLine(fields: Record<string, string | number | boolean>): void {
  console.log(JSON.stringify({ svc: "omr", ...fields }));
}

const enc = new TextEncoder();

/** Constant-time compare: hash both sides to the same length, then crypto.subtle.timingSafeEqual. */
async function sameSecret(given: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

function configuredSecret(env: Env): string | null {
  const s = (env.OMR_HOMR_SECRET ?? "").trim();
  return s.length >= 16 ? s : null;
}

// ---------------------------------------------------------------------------------------------
// The Durable Object that owns the one container

export class OmrContainer extends DurableObject<Env> {
  private starting: Promise<void> | undefined;
  private monitoring: Promise<void> | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const container = ctx.container;
    if (container?.running) {
      // After a Durable Object restart (e.g. a deploy) the timeout and the exit watch are gone; set them again.
      void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(SLEEP_AFTER_MS));
      this.watchExit();
    }
  }

  /** Only the Worker below calls this (the binding is not reachable from outside). */
  async fetch(request: Request): Promise<Response> {
    const container = this.ctx.container;
    if (!container) return json(500, { ok: false, error: "no_container" });
    const secret = configuredSecret(this.env);
    if (!secret) return json(503, { ok: false, error: "not_configured" });

    const url = new URL(request.url);
    const body = request.method === "POST" ? await request.arrayBuffer() : null;

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        this.starting ??= this.startAndWait(secret).finally(() => {
          this.starting = undefined;
        });
        await this.starting;
      } catch {
        return json(503, { ok: false, error: "starting" }, { "Retry-After": "20" });
      }
      await container.setInactivityTimeout(SLEEP_AFTER_MS);

      let res: Response;
      try {
        res = await container.getTcpPort(CONTAINER_PORT).fetch(`http://container${url.pathname}${url.search}`, {
          method: request.method,
          headers: {
            [SECRET_HEADER]: secret,
            ...(request.headers.get("Content-Type") ? { "Content-Type": request.headers.get("Content-Type")! } : {}),
          },
          body,
          signal: AbortSignal.timeout(READ_TIMEOUT_MS),
        });
      } catch (e) {
        if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) {
          return json(504, { ok: false, error: "timeout" });
        }
        return json(502, { ok: false, error: "container_error" });
      }

      // The Worker already checked the secret, so a 401 here means the running container still has an
      // older secret (it was changed in the dashboard while the container was awake): restart it once.
      if (res.status === 401 && attempt === 0) {
        await res.body?.cancel();
        logLine({ ev: "restart_stale_secret" });
        await container.destroy().catch(() => {});
        continue;
      }
      // Pass the container's answer through unchanged (status, JSON body, Retry-After on 503 busy).
      const headers = new Headers(JSON_HEADERS);
      const retry = res.headers.get("Retry-After");
      if (retry) headers.set("Retry-After", retry);
      return new Response(res.body, { status: res.status, headers });
    }
    return json(401, { ok: false, error: "unauthorized" });
  }

  private async startAndWait(secret: string): Promise<void> {
    const container = this.ctx.container!;
    const t0 = Date.now();
    const image = container.images[IMAGE_KEY];
    if (!image) throw new Error("no image");
    if (container.running) {
      // A deploy with a new image does not replace a running container (durable_object policy). The image
      // this container was started from is stored; if it is not the current one, restart once.
      const had = await this.ctx.storage.get<string>("image");
      if (had !== image) {
        logLine({ ev: "restart_new_image" });
        await container.destroy().catch(() => {});
      }
    }
    let cold = false;
    if (!container.running) {
      cold = true;
      // durable_object scheduling policy: the image and the instance size are chosen here
      // (https://developers.cloudflare.com/containers/configuration/scheduling-policy/,
      //  https://developers.cloudflare.com/containers/api/durable-object-container/).
      container.start({
        image,
        instance: INSTANCE_TYPE,
        env: { OMR_HOMR_SECRET: secret, PORT: String(CONTAINER_PORT) },
        // The models are baked into the image; the engine never needs the Internet.
        enableInternet: false,
      });
      await this.ctx.storage.put("image", image);
      this.watchExit();
    }
    await container.setInactivityTimeout(SLEEP_AFTER_MS);

    // start() returns before the server is up; poll the container's /health (200 once the engine is loaded).
    const port = container.getTcpPort(CONTAINER_PORT);
    while (Date.now() - t0 < READY_TIMEOUT_MS) {
      try {
        const r = await port.fetch("http://container/health", { signal: AbortSignal.timeout(2000) });
        await r.body?.cancel();
        if (r.ok) {
          if (cold) logLine({ ev: "cold_start", ms: Date.now() - t0 });
          return;
        }
      } catch {
        // not listening yet
      }
      await scheduler.wait(500);
    }
    logLine({ ev: "start_timeout", ms: Date.now() - t0 });
    throw new Error("container not ready");
  }

  private watchExit(): void {
    if (this.monitoring) return;
    this.monitoring = this.ctx
      .container!.monitor()
      .then(() => logLine({ ev: "container_exit", code: 0 }))
      .catch((e: unknown) => {
        const code = typeof (e as { exitCode?: unknown })?.exitCode === "number" ? (e as { exitCode: number }).exitCode : -1;
        logLine({ ev: "container_exit", code });
      })
      .finally(() => {
        this.monitoring = undefined;
      });
    this.ctx.waitUntil(this.monitoring);
  }
}

// ---------------------------------------------------------------------------------------------
// The Worker

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const t0 = Date.now();
    const url = new URL(request.url);
    const route = url.pathname;

    // Tiny public health: answered here, does NOT wake the container, says nothing about it.
    if (route === "/health") {
      if (request.method !== "GET" && request.method !== "HEAD") return json(405, { ok: false, error: "method_not_allowed" });
      return json(200, { ok: true, service: "wordalive-omr", workerVersion: WORKER_VERSION });
    }
    if (route !== "/v1/read" && route !== "/v1/health") return json(404, { ok: false, error: "not_found" });

    const secret = configuredSecret(env);
    if (!secret) {
      logLine({ route, status: 503, err: "not_configured" });
      return json(503, { ok: false, error: "not_configured" });
    }
    if (!(await sameSecret(request.headers.get(SECRET_HEADER) ?? "", secret))) {
      logLine({ route, status: 401 });
      return json(401, { ok: false, error: "unauthorized" });
    }

    const stub = env.OMR.getByName(INSTANCE_NAME);

    if (route === "/v1/health") {
      if (request.method !== "GET") return json(405, { ok: false, error: "method_not_allowed" });
      const res = await stub.fetch("http://omr/health");
      logLine({ route, status: res.status, ms: Date.now() - t0 });
      return res;
    }

    // POST /v1/read
    if (request.method !== "POST") return json(405, { ok: false, error: "method_not_allowed" });
    const declared = Number(request.headers.get("Content-Length") ?? "-1");
    if (Number.isFinite(declared) && declared > MAX_BYTES) {
      await request.body?.cancel();
      logLine({ route, status: 413, bytes: declared });
      return json(413, { ok: false, error: "too_large", maxBytes: MAX_BYTES });
    }
    // Buffer the page (<= 20 MB): the container's HTTP server needs a Content-Length, not a chunked stream.
    const body = await request.arrayBuffer();
    if (body.byteLength === 0) return json(411, { ok: false, error: "length_required" });
    if (body.byteLength > MAX_BYTES) {
      logLine({ route, status: 413, bytes: body.byteLength });
      return json(413, { ok: false, error: "too_large", maxBytes: MAX_BYTES });
    }
    const page = url.searchParams.get("page");
    const forwardUrl = page !== null ? `http://omr/v1/read?page=${encodeURIComponent(page)}` : "http://omr/v1/read";
    const contentType = request.headers.get("Content-Type");
    const res = await stub.fetch(forwardUrl, {
      method: "POST",
      headers: contentType ? { "Content-Type": contentType } : {},
      body,
    });
    logLine({ route, status: res.status, bytes: body.byteLength, ms: Date.now() - t0 });
    return res;
  },
} satisfies ExportedHandler<Env>;

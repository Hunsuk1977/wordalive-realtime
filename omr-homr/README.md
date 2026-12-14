# wordalive-omr — sheet-music reading service (Cloudflare Worker + Container)

This folder is a **separate Cloudflare Worker** named `wordalive-omr`. It has nothing to do with the
realtime caption relay at the root of this repository: different name, different config, different build.
Nothing in the relay's files is used or changed by it.

What it does: it reads **one page** of printed music (a PNG / JPEG picture, or one page of a PDF) with the
open-source engine [homr](https://github.com/liebharc/homr) and answers MusicXML plus a few numbers
(bars, staff lines, seconds). The engine is a Python program, so it runs in a
[Cloudflare Container](https://developers.cloudflare.com/containers/); the small Worker in front of it checks
the password (shared secret), refuses oversized uploads, wakes the container when needed and lets it sleep
when idle.

```
app (server function) ──HTTPS──► Worker wordalive-omr ──► Durable Object "omr-1" ──► container (container/app.py + homr)
                         X-OMR-Secret checked here first          starts / stops it        checks the secret again
```

## Files

| path | what |
|---|---|
| `src/index.ts` | the Worker and the Durable Object that owns the one container |
| `wrangler.jsonc` | Worker config: name, container, Durable Object binding, observability |
| `container/app.py` | the HTTP wrapper around homr (same file as the app repository's service; unchanged) |
| `container/Dockerfile` | the image: Python 3.13 slim, pinned packages, **models baked in at build time**, runs as a non-root user |
| `container/requirements.txt` | the pinned Python packages |
| `LICENSE`, `NOTICE.md` (also inside `container/`) | AGPL-3.0 text and the attributions |
| `package.json`, `package-lock.json`, `tsconfig.json` | Wrangler, TypeScript and the Workers types, pinned |

## The API (what the app calls)

| route | secret? | what |
|---|---|---|
| `GET /health` | no | answered by the Worker alone: `{"ok":true,"service":"wordalive-omr","workerVersion":"0.1.0"}`. **Never wakes the container**, says nothing about it. |
| `GET /v1/health` | yes | wakes the container if it sleeps and returns its own health (`engineVersion`, `coldStartSeconds`). |
| `POST /v1/read[?page=N]` | yes | body = the raw file bytes (`Content-Type: image/png`, `image/jpeg` or `application/pdf`), ≤ 20 MB. Answer = the container's JSON, passed through unchanged. |

Header: `X-OMR-Secret: <OMR_HOMR_SECRET>`. The app's existing settings work as they are:

- `OMR_HOMR_URL` = `https://wordalive-omr.<your-workers-subdomain>.workers.dev` (no path, no trailing slash)
- `OMR_HOMR_SECRET` = the same value as this Worker's secret

Error answers are JSON `{"ok": false, "error": code}`:

| status | code | from | app shows (pianoOmr.functions.ts) |
|---|---|---|---|
| 401 | `unauthorized` | Worker (before the container) or container | `auth` |
| 405 / 404 | `method_not_allowed` / `not_found` | Worker | `upstream` |
| 411 | `length_required` | Worker / container | `upstream` |
| 413 | `too_large` (Worker, before the container) / `too_many_pixels` / `too_many_pages` | Worker / container | `too_large` |
| 415, 422 | `unsupported_type`, `no_staff`, `bad_image`, `bad_pdf`, `no_such_page` | container | `unreadable` / `no_staff` |
| 503 | `starting` (the container did not come up within 60 s; `Retry-After: 20`) | Worker | `busy` |
| 503 | `busy` (one page at a time), `engine_not_ready` | container | `busy` |
| 503 | `not_configured` (the secret is not set on the Worker) | Worker | `busy` |
| 504 | `timeout` (container's 90 s page limit, or the Worker's 110 s wait) | container / Worker | `timeout` |
| 500 | `engine_error` (+ exception type and homr file, never a message), `engine_died` | container | `upstream` |
| 502 | `container_error` (could not reach the container) | Worker | `upstream` |

Logs hold numbers only: route, status, byte count, milliseconds, container exit code, cold-start milliseconds.
No file names, no query values, no headers, no content. (`container/app.py` sends homr's own output to
`/dev/null` for the same reason.)

## How Cloudflare builds it from Git (Workers Builds)

Cloudflare's Git integration ("Workers Builds") can build this folder on its own: set the Worker's
**Root directory** to `omr-homr`, keep the **Deploy command** `npx wrangler deploy`, leave the **Build
command** empty. `wrangler deploy` uploads the Worker, then builds `container/Dockerfile` and pushes the image
to Cloudflare's own registry ("Dockerfile builds can run in the Workers Builds environment" —
[Deploy Containers](https://developers.cloudflare.com/containers/guides/deploy/)). The wrangler version used is
the one pinned in `package.json` ([Build configuration](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/)).

Build limits (Workers Paid, [Limits & pricing](https://developers.cloudflare.com/workers/ci-cd/builds/limits-and-pricing/)):
20-minute timeout per build, 6,000 build minutes a month included (then $0.005 a minute), 4 vCPU, 8 GB memory,
20 GB disk. This image (estimate ≈ 0.7–0.8 GB: ~570 MB of Python packages incl. ~170 MB of models, plus the
slim base) should build in a few minutes; the image must fit the instance's disk (16 GB here)
([Limits](https://developers.cloudflare.com/containers/platform/limits/)).

The first deploy can take **several minutes** before the container answers: the Worker URL works first, and
container calls can fail until Cloudflare has provisioned the image
([Get started](https://developers.cloudflare.com/containers/get-started/)).

### Setting it up (owner, in the dashboard)

**Before anything is merged into `main`**, protect the relay (see the next section), then:

1. Dashboard → **Workers & Pages** → **Create application** → **GitHub** → choose the repository
   `wordalive-realtime`.
2. On the configure page: project name `wordalive-omr`; **Build command**: leave empty;
   **Deploy command**: `npx wrangler deploy`; under **Advanced settings** → **Path** / **Root directory**:
   `omr-homr`. Select **Deploy** (some screens say **Save and Deploy**).
3. Wait for the build to finish (the build log shows `models baked: [...]` when the image step ran).
4. Open the new Worker → **Settings** → **Variables and Secrets** → **Add** → Type **Secret**,
   Variable name `OMR_HOMR_SECRET`, Value: a long random string (at least 16 characters; e.g. 48 hex
   characters) → **Deploy**. Until this is set the Worker answers `503 not_configured` and never starts a container.
5. **Settings** → **Build** → **Build watch paths**: Include paths `omr-homr/*`, Exclude paths empty. (Then a
   push that only touches the relay does not rebuild this Worker.)
6. **Settings** → **Build** → **Branch control**: production branch `main`; untick **Enable Preview Builds**
   (a preview of a container Worker is only partly supported and is not needed).
7. Wait a few minutes, then test with curl (below). Put the same secret value and the Worker's URL into the app's
   `OMR_HOMR_SECRET` / `OMR_HOMR_URL`.

## Protecting the realtime relay (do this first)

The relay Worker at the repository root is already connected to this repository. By default **any** change to
**any** file in the repository triggers its build
([Build watch paths](https://developers.cloudflare.com/workers/ci-cd/builds/build-watch-paths/)): a commit on
`main` that only adds `omr-homr/` would still run the relay's `npx wrangler deploy` and redeploy the relay —
with the same code, but a redeploy restarts its Durable Objects, which drops the live caption sockets in a
running service. To prevent it:

1. Relay Worker (`wordalive-realtime`) → **Settings** → **Build** → **Build watch paths** →
   Include paths `*`, Exclude paths `omr-homr/*` → save.
2. Same page, **Branch control**: check whether **Enable Preview Builds** is on. If it is, a push of the
   `omr-homr` branch builds the relay too, but only as a preview / uploaded version (`npx wrangler preview`, or
   `npx wrangler versions upload` on Workers connected before Worker Previews) — it does not change what serves
   traffic. The watch-path exclusion above also skips those builds.
3. Only then merge / push `omr-homr/` into `main`, **outside service hours**.

Caveats from the same page: path matching is skipped — and every connected Worker builds — when a push has
**0 changed files, 3000+ changed files or 20+ commits**. Keep the merge to a few commits, and still avoid
pushing during a live service.

## Container lifecycle

- **One instance**, named `omr-1`. The `durable_object` scheduling policy has no `max_instances`; the cap is in
  the code: every request goes to that one name, so at most one container runs. homr reads one page at a time
  anyway (a second simultaneous request gets `503 busy`).
- **Sleep**: the container stops after **5 minutes** without a request (`setInactivityTimeout`,
  [Durable Object Container API](https://developers.cloudflare.com/containers/api/durable-object-container/)).
  Memory and disk are billed while it is awake, CPU only while it works.
- **Waking**: the first request starts the container, waits up to 60 s for its `/health`, then sends the page.
- **Request timeout**: 110 s from the Worker to the container (the container stops a page itself at 90 s; the app
  gives up at 120 s).
- **No Internet** for the container (`enableInternet: false`): the models are in the image.
- **New image after a deploy**: a running container is not replaced by a deploy under this policy, so the Durable
  Object remembers which image it started and restarts the container once if the image changed.
- **Secret changed** while the container was awake: the container would refuse the new secret; the Durable Object
  then restarts it once with the new value.

### Why `durable_object` scheduling and not the `Container` helper class

Checked 2026-12-14: Cloudflare marks the `@cloudflare/containers` package as deprecated
([migration guide](https://developers.cloudflare.com/containers/guides/migrate-to-durable-object-container-api/))
and Wrangler 4.173 warns that the `default` scheduling policy is deprecated. A scheduling policy can never be
changed on an existing application ([Scheduling policy](https://developers.cloudflare.com/containers/configuration/scheduling-policy/)),
so this new application starts on the `durable_object` policy (documented as beta) with the plain Durable Object
Container API (`ctx.container`), following the
[Stateless instances](https://developers.cloudflare.com/containers/examples/stateless/) example. The class is
declared with `exports` (SQLite storage) instead of the legacy `migrations` list
([Wrangler configuration](https://developers.cloudflare.com/containers/configuration/wrangler/)).

## Instance size and cost

Measured (2 vCPU / 8 GB cloud VM, no Docker): engine peak **1.56 GB RAM**; **10–20 s** a page (median 13.7 s),
hard photos up to 35 s; 1 vCPU roughly doubles that. Engine ready **0.6–1.0 s** after the process starts.

Instance types ([Limits](https://developers.cloudflare.com/containers/platform/limits/)): `standard-2` is 1 vCPU /
6 GiB (pages would take ~30 s, hard photos ~70 s — too close to the 90 s limit); **`standard-3` is 2 vCPU / 8 GiB /
16 GB disk** — chosen. (`standard-4`, 4 vCPU / 12 GiB, costs more per idle second; homr does not scale well past
2 cores in our runs — not measured on 4.) A custom size (e.g. 2 vCPU / 3 GiB / 4 GB disk via
`instance: { vcpu, memoryMib, diskMb }`) would cut the idle memory cost by more than half; not used for the first
deploy because the named type is the documented, simplest choice.

Prices (Workers Paid, [Containers pricing](https://developers.cloudflare.com/containers/pricing/), checked
2026-12-14): $0.000020 per vCPU-second (**active use only**), $0.0000025 per GiB-second of memory and
$0.00000007 per GB-second of disk (**provisioned, for every second the container is awake**). Included each month:
375 vCPU-minutes, 25 GiB-hours of memory, 200 GB-hours of disk.

**Per page** (estimate: 16 s, both vCPUs busy the whole time — an upper bound for CPU):

```
CPU     2 vCPU × 16 s = 32 vCPU-s  × $0.000020    = $0.00064
memory  8 GiB  × 16 s = 128 GiB-s  × $0.0000025   = $0.00032
disk    16 GB  × 16 s = 256 GB-s   × $0.00000007  = $0.000018
                                              ≈ $0.00098  (about a tenth of a cent)
```

**Per wake-up** (estimate: the 5-minute idle tail before it sleeps, plus ~20 s of start-up; CPU ≈ 0 while idle):

```
memory  8 GiB × 320 s = 2,560 GiB-s × $0.0000025  = $0.0064
disk    16 GB × 320 s = 5,120 GB-s  × $0.00000007 = $0.00036
                                              ≈ $0.0068
```

So one sitting of 10 pages ≈ 10 × $0.00098 + $0.0068 ≈ **$0.017** (estimate). The monthly included amounts cover
roughly 3.1 hours awake (25 GiB-h ÷ 8 GiB — memory runs out first) and ~700 pages of CPU (22,500 vCPU-s ÷ 32), i.e.
about 20 such sittings a month at no extra cost (estimate). Also billed but small and not computed here: Worker
requests and the Durable Object's requests and duration (their own pricing pages), and container logs at the
Workers Logs rate. Egress (the MusicXML answer, tens of KB) is negligible.

## Licences (read before going live)

- **This folder** (Worker + wrapper): AGPL-3.0 (`LICENSE`). It is public source in this repository, which also
  satisfies AGPL §13 for users who interact with the running service.
- **homr 1.0.0** (installed from PyPI at image build time, not copied here): AGPL-3.0 with the "homr app
  permission" (`LICENSE_EXCEPTION.md` in homr's package). The app that calls this service must show
  **"Uses homr (https://github.com/liebharc/homr), licensed under AGPL-3.0"** in its credits / About screen.
  The wrapper does not change homr's files (it routes one function name through a switch at run time; see `NOTICE.md`).
- **Model weights**: CC BY-SA 4.0 (homr's README); the image ships them unchanged. Attribution is needed. homr's
  `LICENSE_WEIGHTS.md` and `LICENSE_FAQ.md` (training-data licences, commercial use) are **not yet read** —
  read both in homr's repository before going live.
- Other packages in the image (onnxruntime, OpenCV, NumPy, Pillow, pypdfium2, rapidocr, requests) keep their own
  permissive licences inside the image.

## Testing with curl

```sh
URL=https://wordalive-omr.<your-workers-subdomain>.workers.dev
SECRET='<the value you put in OMR_HOMR_SECRET>'

curl -s $URL/health                                      # 200, never wakes the container
curl -s -o /dev/null -w '%{http_code}\n' -X POST $URL/v1/read --data-binary @page.png   # 401
curl -s -H "X-OMR-Secret: $SECRET" $URL/v1/health        # wakes the container (first time: seconds)
curl -s -X POST -H "X-OMR-Secret: $SECRET" -H 'Content-Type: image/png' \
     --data-binary @page.png $URL/v1/read | head -c 300   # {"ok": true, "musicxml": "<?xml ...
curl -s -X POST -H "X-OMR-Secret: $SECRET" -H 'Content-Type: application/pdf' \
     --data-binary @sheet.pdf "$URL/v1/read?page=2"
```

Use invented or public-domain test pages, never customers' sheets, for tests.

## Local checks (developers)

```sh
cd omr-homr
npm ci
npx tsc --noEmit                                   # type-check
npx wrangler deploy --dry-run --containers-rollout=none --outdir dist   # validates config + bundle, no Docker
# the full dry run (without --containers-rollout=none) also builds the image and needs Docker

# The wrapper alone, without Docker (a Python 3.11–3.13 venv):
python -m venv .venv && .venv/bin/pip install -r container/requirements.txt && .venv/bin/homr --init --no-title
OMR_HOMR_SECRET=<16+ chars> PORT=8080 .venv/bin/python container/app.py
```

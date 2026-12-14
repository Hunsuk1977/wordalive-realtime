# SPDX-License-Identifier: AGPL-3.0-only
"""omr-homr: a small HTTP wrapper around homr (https://github.com/liebharc/homr).

POST /v1/read   one image (PNG / JPEG) or one PDF page  ->  MusicXML + a few numbers
GET  /health    is the engine loaded (no secret, no content)

Rules this file keeps:
- Shared-secret header (X-OMR-Secret) checked in constant time; the secret comes from the env var
  OMR_HOMR_SECRET and the server refuses to start without one.
- Size limits (bytes, pixels, PDF page), one job at a time (a second request gets 503 busy), a hard
  timeout (the engine runs in a child process that is killed and restarted on timeout).
- Nothing is stored: every request gets its own temporary folder, deleted when the answer is sent.
- Nothing about the content is logged: one line per request with the status code, seconds and counts.
- homr is called, never copied or edited. Its known crash in the time-signature / bar-number reader
  (homr.number_recognition, an IndexError on some tilted photos) is caught; the page is then read
  again with that one step turned off, and the answer says so in `warnings`.
"""

from __future__ import annotations

import hmac
import json
import multiprocessing as mp
import os
import sys
import tempfile
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

WRAPPER_VERSION = "0.1.0"

PORT = int(os.environ.get("PORT", "8080"))
MAX_BYTES = int(os.environ.get("OMR_MAX_BYTES", str(20 * 1024 * 1024)))
MAX_PIXELS = int(os.environ.get("OMR_MAX_PIXELS", str(40_000_000)))
MAX_PDF_PAGES = int(os.environ.get("OMR_MAX_PDF_PAGES", "40"))
TIMEOUT_S = float(os.environ.get("OMR_TIMEOUT_S", "90"))
# Seconds a cold engine may take to load its models before the first request can run.
START_TIMEOUT_S = float(os.environ.get("OMR_START_TIMEOUT_S", "180"))
PDF_DPI = 300

KINDS = {"image/png": ".png", "image/jpeg": ".jpg", "application/pdf": ".pdf"}


def log(*parts: object) -> None:
    """Counts and codes only — never file names, never content."""
    print("[omr-homr]", *parts, file=sys.stderr, flush=True)


# ---------------------------------------------------------------------------------------------
# The engine (child process)


def _sniff(data: bytes) -> str | None:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith(b"%PDF-"):
        return "application/pdf"
    return None


def _in_number_reader(exc: BaseException) -> bool:
    tb = exc.__traceback__
    while tb is not None:
        if tb.tb_frame.f_code.co_filename.replace("\\", "/").endswith("homr/number_recognition.py"):
            return True
        tb = tb.tb_next
    return False


def count_numbers(xml: str) -> dict:
    """Bars and staff lines of the first part (the melody / top part), parts in all."""
    import xml.etree.ElementTree as ET  # noqa: PLC0415

    root = ET.fromstring(xml)
    parts = root.findall("part")
    first = parts[0] if parts else None
    measures = first.findall("measure") if first is not None else []
    systems = 0
    for i, m in enumerate(measures):
        pr = m.find("print")
        if i == 0 or (pr is not None and (pr.get("new-system") == "yes" or pr.get("new-page") == "yes")):
            systems += 1
    return {"bars": len(measures), "systems": systems, "parts": len(parts)}


def _engine_main(conn) -> None:  # pragma: no cover - runs in the child
    # homr prints its progress — including the temp path and the recognised symbols (the music
    # itself) — to stdout / stderr. The child's output goes nowhere; only the parent logs (counts).
    devnull = os.open(os.devnull, os.O_WRONLY)
    os.dup2(devnull, 1)
    os.dup2(devnull, 2)
    sys.stdout = sys.stderr = open(os.devnull, "w")  # noqa: SIM115
    os.environ.setdefault("OMP_NUM_THREADS", str(os.cpu_count() or 2))
    try:
        import cv2  # noqa: PLC0415
        import homr.main as hm  # noqa: PLC0415
        import homr.staff_parsing as sp  # noqa: PLC0415
        from homr.music_xml_generator import XmlGeneratorArguments  # noqa: PLC0415
        from PIL import Image  # noqa: PLC0415

        Image.MAX_IMAGE_PIXELS = MAX_PIXELS
        # The models must already be in the image (Dockerfile: `homr --init`). No download at request time.
        if os.environ.get("OMR_ALLOW_DOWNLOAD") != "1":
            hm.download_utils.download_file = _no_download  # type: ignore[attr-defined]
        hm.download_weights(False, False, False)
        import onnxruntime as ort  # noqa: PLC0415

        ort.set_default_logger_severity(3)
        from importlib.metadata import version  # noqa: PLC0415

        homr_version = version("homr")
    except BaseException as e:  # noqa: BLE001
        conn.send({"ready": False, "error": type(e).__name__})
        return

    original_read_numbers = sp.read_numbers
    skip = {"on": False}

    def read_numbers(gray, symbols, staff):  # same signature as homr's
        if skip["on"]:
            return symbols
        return original_read_numbers(gray, symbols, staff)

    # homr.staff_parsing imported read_numbers by name; route that one name through the switch above.
    sp.read_numbers = read_numbers
    cfg = hm.ProcessingConfig(False, False, False, False, -1, False, False, False, False)
    conn.send({"ready": True, "version": homr_version})

    while True:
        try:
            job = conn.recv()
        except EOFError:
            return
        t0 = time.monotonic()
        warnings: list[str] = []
        try:
            path, kind, page = job["path"], job["kind"], job["page"]
            pages = 1
            if kind == "application/pdf":
                path, pages = _render_pdf_page(path, page)
            with Image.open(path) as im:
                w, h = im.size
            if w * h > MAX_PIXELS:
                conn.send({"ok": False, "error": "too_many_pixels"})
                continue
            if cv2.imread(path) is None:
                conn.send({"ok": False, "error": "bad_image"})
                continue
            retried = False
            try:
                xml_path = hm.process_image(path, cfg, XmlGeneratorArguments(False, None, None))
            except hm.NoStaffDetectedError:
                conn.send({"ok": False, "error": "no_staff", "seconds": round(time.monotonic() - t0, 2)})
                continue
            except Exception as e:  # noqa: BLE001
                if not _in_number_reader(e):
                    raise
                # The known crash: read the page again without the number reader.
                warnings.append("number_reader_skipped")
                retried = True
                skip["on"] = True
                try:
                    xml_path = hm.process_image(path, cfg, XmlGeneratorArguments(False, None, None))
                finally:
                    skip["on"] = False
            with open(xml_path, encoding="utf-8") as f:
                xml = f.read()
            nums = count_numbers(xml)
            if nums["bars"] == 0:
                warnings.append("no_bars")
            conn.send(
                {
                    "ok": True,
                    "musicxml": xml,
                    "numbers": {
                        "engine": "homr",
                        "engineVersion": homr_version,
                        "wrapperVersion": WRAPPER_VERSION,
                        "seconds": round(time.monotonic() - t0, 2),
                        **nums,
                        "page": page,
                        "pages": pages,
                        "width": w,
                        "height": h,
                        "retried": retried,
                        "warnings": warnings,
                    },
                }
            )
        except _PageError as e:
            conn.send({"ok": False, "error": str(e)})
        except Exception as e:  # noqa: BLE001
            # Exception type and the homr module it came from only (no messages: they can hold paths).
            where = ""
            tb = traceback.extract_tb(e.__traceback__)
            for fr in reversed(tb):
                if "/homr/" in fr.filename.replace("\\", "/"):
                    where = os.path.basename(fr.filename)
                    break
            conn.send({"ok": False, "error": "engine_error", "type": type(e).__name__, "where": where})


class _PageError(Exception):
    pass


def _no_download(*_a, **_k):  # pragma: no cover
    raise RuntimeError("model_missing")


def _render_pdf_page(pdf_path: str, page: int) -> tuple[str, int]:  # pragma: no cover - child
    import cv2  # noqa: PLC0415
    import numpy as np  # noqa: PLC0415
    import pypdfium2 as pdfium  # noqa: PLC0415
    from homr.autocrop import autocrop  # noqa: PLC0415

    try:
        pdf = pdfium.PdfDocument(pdf_path)
    except Exception as e:  # noqa: BLE001
        raise _PageError("bad_pdf") from e
    try:
        n = len(pdf)
        if n > MAX_PDF_PAGES:
            raise _PageError("too_many_pages")
        if page < 1 or page > n:
            raise _PageError("no_such_page")
        p = pdf[page - 1]
        wpt, hpt = p.get_size()
        scale = PDF_DPI / 72.0
        if wpt * hpt * scale * scale > MAX_PIXELS:
            scale = (MAX_PIXELS / (wpt * hpt)) ** 0.5
        rgb = np.array(p.render(scale=scale).to_pil().convert("RGB"))
        out = os.path.join(os.path.dirname(pdf_path), "page.png")
        cv2.imwrite(out, autocrop(cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)))
        return out, n
    finally:
        pdf.close()


class Engine:
    """One child process with the models loaded; one job at a time; killed + restarted on timeout."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.proc: mp.Process | None = None
        self.conn = None
        self.version = ""
        self.ready = False
        self.cold_start_s = 0.0
        self._start()

    def _start(self) -> None:
        ctx = mp.get_context("spawn")
        parent, child = ctx.Pipe()
        t0 = time.monotonic()
        self.proc = ctx.Process(target=_engine_main, args=(child,), daemon=True)
        self.proc.start()
        self.conn = parent
        self.ready = False
        if parent.poll(START_TIMEOUT_S):
            msg = parent.recv()
            self.ready = bool(msg.get("ready"))
            self.version = msg.get("version", "")
            if not self.ready:
                log("engine start failed", msg.get("error", "?"))
        else:
            log("engine start timed out")
        self.cold_start_s = round(time.monotonic() - t0, 2)
        log("engine ready" if self.ready else "engine NOT ready", f"start_s={self.cold_start_s}")

    def _restart(self) -> None:
        if self.proc is not None and self.proc.is_alive():
            self.proc.kill()
            self.proc.join(5)
        self._start()

    def run(self, path: str, kind: str, page: int) -> dict:
        if not self.lock.acquire(blocking=False):
            return {"ok": False, "error": "busy"}
        try:
            if not self.ready:
                self._restart()
                if not self.ready:
                    return {"ok": False, "error": "engine_not_ready"}
            assert self.conn is not None
            self.conn.send({"path": path, "kind": kind, "page": page})
            if not self.conn.poll(TIMEOUT_S):
                log("timeout; restarting the engine")
                self._restart()
                return {"ok": False, "error": "timeout"}
            try:
                return self.conn.recv()
            except EOFError:
                log("engine died; restarting")
                self._restart()
                return {"ok": False, "error": "engine_died"}
        finally:
            self.lock.release()


# ---------------------------------------------------------------------------------------------
# HTTP

STATUS = {
    "busy": 503,
    "engine_not_ready": 503,
    "timeout": 504,
    "engine_died": 500,
    "engine_error": 500,
    "no_staff": 422,
    "bad_image": 422,
    "bad_pdf": 422,
    "too_many_pixels": 413,
    "too_many_pages": 413,
    "no_such_page": 422,
}


def make_handler(engine: Engine, secret: str):
    class Handler(BaseHTTPRequestHandler):
        server_version = "omr-homr/" + WRAPPER_VERSION
        sys_version = ""

        def log_message(self, *_args) -> None:  # the default logs the request line; we log our own
            return

        def _json(self, code: int, obj: dict, extra_headers: dict | None = None) -> None:
            body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            for k, v in (extra_headers or {}).items():
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:  # noqa: N802
            if urlparse(self.path).path == "/health":
                self._json(
                    200 if engine.ready else 503,
                    {"ok": engine.ready, "engine": "homr", "engineVersion": engine.version, "wrapperVersion": WRAPPER_VERSION, "coldStartSeconds": engine.cold_start_s},
                )
                return
            self._json(404, {"ok": False, "error": "not_found"})

        def do_POST(self) -> None:  # noqa: N802
            t0 = time.monotonic()
            url = urlparse(self.path)
            if url.path != "/v1/read":
                self._json(404, {"ok": False, "error": "not_found"})
                return
            given = self.headers.get("X-OMR-Secret", "")
            if not hmac.compare_digest(given.encode("utf-8"), secret.encode("utf-8")):
                self._json(401, {"ok": False, "error": "unauthorized"})
                log("status=401")
                return
            try:
                length = int(self.headers.get("Content-Length", "-1"))
            except ValueError:
                length = -1
            if length <= 0:
                self._json(411, {"ok": False, "error": "length_required"})
                return
            if length > MAX_BYTES:
                self._json(413, {"ok": False, "error": "too_large", "maxBytes": MAX_BYTES})
                log("status=413")
                return
            data = self.rfile.read(length)
            kind = _sniff(data)
            declared = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
            # The bytes decide (PNG / JPEG / PDF signatures); a declared type of ours that disagrees is refused.
            if kind is None or (declared in KINDS and declared != kind):
                self._json(415, {"ok": False, "error": "unsupported_type"})
                log("status=415")
                return
            try:
                page = int(parse_qs(url.query).get("page", ["1"])[0])
            except ValueError:
                page = 0
            if page < 1 or page > MAX_PDF_PAGES:
                self._json(422, {"ok": False, "error": "no_such_page"})
                return
            with tempfile.TemporaryDirectory(prefix="omr-") as tmp:
                path = os.path.join(tmp, "in" + KINDS[kind])
                with open(path, "wb") as f:
                    f.write(data)
                del data
                res = engine.run(path, kind, page)
            # The temporary folder (upload, rendered page, MusicXML, homr's teaser picture) is gone here.
            if res.get("ok"):
                nums = res["numbers"]
                self._json(200, {"ok": True, "musicxml": res["musicxml"], "numbers": nums})
                log(f"status=200 sec={nums['seconds']} bars={nums['bars']} systems={nums['systems']} retried={int(nums['retried'])}")
                return
            err = res.get("error", "engine_error")
            code = STATUS.get(err, 500)
            out = {"ok": False, "error": err}
            if err == "engine_error":
                out["type"] = res.get("type", "")
                out["where"] = res.get("where", "")
            self._json(code, out, {"Retry-After": "20"} if code == 503 else None)
            log(f"status={code} error={err} {out.get('where', '')} total_s={round(time.monotonic() - t0, 2)}")

    return Handler


def main() -> None:
    secret = os.environ.get("OMR_HOMR_SECRET", "")
    if len(secret) < 16:
        log("OMR_HOMR_SECRET is missing or shorter than 16 characters; refusing to start")
        sys.exit(2)
    engine = Engine()
    server = ThreadingHTTPServer(("0.0.0.0", PORT), make_handler(engine, secret))
    log(f"listening on port {PORT}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()

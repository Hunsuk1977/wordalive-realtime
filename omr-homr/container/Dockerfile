# omr-homr for Cloudflare Containers — CPU only, linux/amd64 (the only architecture Containers runs).
# The models are downloaded at BUILD time (`homr --init`) and baked into the image, so a request never
# downloads anything (app.py also refuses to download at run time, and the Worker starts the container
# with Internet access turned off).
FROM --platform=linux/amd64 python:3.13-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_ROOT_USER_ACTION=ignore \
    PORT=8080

WORKDIR /app
COPY requirements.txt .

# One layer: install the pinned packages, bake the models in, show which model files were baked
# (names only), and drop caches so the image stays small.
RUN pip install -r requirements.txt \
 && homr --init --no-title \
 && python -c "import homr, os; print('models baked:', sorted(f for r, _, fs in os.walk(os.path.dirname(homr.__file__)) for f in fs if f.endswith('.onnx')))" \
 && find /usr/local/lib/python3.13 -depth -type d -name __pycache__ -exec rm -rf {} + \
 && rm -rf /root/.cache

COPY app.py LICENSE NOTICE.md ./
RUN useradd --system --uid 10001 --no-create-home omr
USER omr

# The Worker talks to this port (src/index.ts: CONTAINER_PORT).
EXPOSE 8080
CMD ["python", "app.py"]

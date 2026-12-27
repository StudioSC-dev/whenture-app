# Build from the repo root: docker build -f apps/analytics/Dockerfile .
FROM python:3.13-slim

ARG TARGETARCH
ARG SUPERCRONIC_VERSION=v0.2.51
ARG SUPERCRONIC_SHA256_AMD64=cc232108374e8e2b537045f2d5eaa1229f619db314c3ba6a14d38b35dc0aa123
ARG SUPERCRONIC_SHA256_ARM64=4ae22576a78223d8ccdf5f3b3660a5cbb5288416bf0ca96afc4a36d195932b94

COPY --from=ghcr.io/astral-sh/uv:0.13.8 /uv /usr/local/bin/uv

# supercronic: a small cron for containers that logs to stdout and runs as a normal user
RUN set -eu; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl tzdata; \
    case "${TARGETARCH:-amd64}" in \
      amd64) sha="$SUPERCRONIC_SHA256_AMD64" ;; \
      arm64) sha="$SUPERCRONIC_SHA256_ARM64" ;; \
      *) echo "unsupported arch ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /usr/local/bin/supercronic \
      "https://github.com/aptible/supercronic/releases/download/${SUPERCRONIC_VERSION}/supercronic-linux-${TARGETARCH:-amd64}"; \
    echo "${sha}  /usr/local/bin/supercronic" | sha256sum -c -; \
    chmod +x /usr/local/bin/supercronic; \
    apt-get purge -y --auto-remove curl; \
    rm -rf /var/lib/apt/lists/*; \
    useradd --system --create-home --uid 10001 analytics

ENV TZ=Asia/Manila \
    UV_PYTHON_DOWNLOADS=never \
    UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    PATH="/app/.venv/bin:$PATH" \
    PYTHONUNBUFFERED=1

WORKDIR /app

# Dependencies first, so source changes do not reinstall them
COPY apps/analytics/pyproject.toml apps/analytics/uv.lock apps/analytics/.python-version ./
RUN uv sync --frozen --no-dev --no-install-project

COPY apps/analytics/src ./src
COPY apps/analytics/crontab ./crontab
RUN uv sync --frozen --no-dev && chown -R analytics:analytics /app

USER analytics

# 05:00 Asia/Manila every day (TZ above); the schedule lives in ./crontab
CMD ["supercronic", "/app/crontab"]

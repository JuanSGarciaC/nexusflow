# syntax=docker/dockerfile:1

# ---- Etapa 1: dependencias y paquete en un entorno virtual aislado ----
FROM ghcr.io/astral-sh/uv:0.13.10 AS uv

FROM python:3.13-slim AS builder
COPY --from=uv /uv /bin/uv

ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PYTHON_DOWNLOADS=never

WORKDIR /app

# Primero solo el lockfile: esta capa se cachea mientras no cambien las dependencias.
COPY pyproject.toml uv.lock ./
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --locked --no-dev --no-install-project

COPY src ./src
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --locked --no-dev --no-editable

# ---- Etapa 2: imagen final mínima, sin uv ni herramientas de compilación ----
FROM python:3.13-slim AS runtime

# La imagen base tarda en reconstruirse tras un parche de Debian: se aplican aquí las
# actualizaciones de seguridad ya publicadas (p. ej. zlib1g), que Trivy exige en el CI.
RUN apt-get update \
    && apt-get upgrade -y --no-install-recommends \
    && rm -rf /var/lib/apt/lists/*

# pip no hace falta en ejecución y arrastra librerías vendorizadas (msgpack, urllib3) con
# CVE que Trivy reporta aunque la app no las use: se elimina para reducir superficie.
RUN python -m pip uninstall -y pip \
    && groupadd --system --gid 10001 app \
    && useradd --system --uid 10001 --gid app --no-create-home --shell /usr/sbin/nologin app

WORKDIR /app
COPY --from=builder --chown=app:app /app/.venv /app/.venv
COPY --chown=app:app alembic.ini ./
COPY --chown=app:app migrations ./migrations

ENV PATH="/app/.venv/bin:$PATH" \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1

USER 10001:10001
EXPOSE 8000

HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
    CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/health/live', timeout=2)"]

CMD ["uvicorn", "nexusflow.main:app_factory", "--factory", "--host", "0.0.0.0", "--port", "8000"]

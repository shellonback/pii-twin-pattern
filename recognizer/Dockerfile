# syntax=docker/dockerfile:1

# Generic image: the same program for every project; models and configuration come from outside.
FROM python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016 AS base

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PYTHONPATH=/app/src

WORKDIR /app

# Every dependency is pinned with its hash; torch comes as the CPU-only build.
COPY requirements.lock .
RUN pip install --require-hashes --no-deps --extra-index-url https://download.pytorch.org/whl/cpu -r requirements.lock

COPY src ./src

RUN useradd --system --uid 10001 --no-create-home recognizer \
    && mkdir /models \
    && chown recognizer /models

# Offline by default: only the download command goes online.
# An empty suffix list URL keeps the email check on the list bundled with its package.
ENV HF_HOME=/models \
    HF_HUB_OFFLINE=1 \
    TRANSFORMERS_OFFLINE=1 \
    HF_HUB_DISABLE_TELEMETRY=1 \
    TLDEXTRACT_PUBLIC_SUFFIX_LIST_URLS= \
    TLDEXTRACT_CACHE=/tmp/tldextract \
    PII_TWIN_CONFIG=/config/models.yaml

# Tests: docker build --target test -t pii-twin-recognizer:test . && docker run --rm pii-twin-recognizer:test
FROM base AS test
COPY requirements-test.lock .
RUN pip install --require-hashes --no-deps --extra-index-url https://download.pytorch.org/whl/cpu -r requirements-test.lock
COPY pyproject.toml models.example.yaml ./
COPY tests ./tests
USER recognizer
ENV HOME=/tmp
CMD ["python", "-m", "pytest", "-q", "-p", "no:cacheprovider"]

FROM base AS runtime
USER recognizer
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 \
    CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=4)"]
ENTRYPOINT ["python", "-m", "pii_twin_recognizer"]
CMD ["serve"]

# The agent image (design-v3 2.4): Python 3.13, ADK and its LiteLLM
# connector, Playwright and Chrome (T27), serving the versioned seam on port
# 8080. It holds no key and keeps nothing on disk.
#
# Built for linux/amd64, the platform Cloudflare Containers run. Every base
# is pinned by digest and every Python package comes from uv.lock with its
# hashes. Chrome is the one Chromium build ("Chrome for Testing") that the
# locked Playwright release pins: `playwright install` downloads that build
# from Playwright's own servers, with the Debian packages it needs from the
# base image's own Debian release. So the Chrome version moves only when the
# Playwright pin in pyproject.toml does, and every step records it
# (/v1/info). The release pipeline (.github/workflows/release-agent.yml) passes
# the image's tag as COS_IMAGE_TAG, so the image can say which tag it is.
#
#   docker build --platform linux/amd64 --build-arg COS_IMAGE_TAG=<tag> -t chief-of-staff-agent:<tag> agent

FROM python:3.13.18-slim-trixie@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7 AS build
COPY build-requirements.txt /tmp/
RUN pip install --no-cache-dir --require-hashes --only-binary=:all: -r /tmp/build-requirements.txt
ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PYTHON_DOWNLOADS=never \
    UV_PROJECT_ENVIRONMENT=/opt/venv
WORKDIR /src
COPY pyproject.toml uv.lock .python-version ./
RUN uv sync --locked --no-dev --no-install-project

FROM python:3.13.18-slim-trixie@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
RUN useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin agent
COPY --from=build /opt/venv /opt/venv
# Chrome, in Playwright's new headless mode (the full build, no separate
# headless shell), readable by every user, with the packages it needs.
# libatomic1: Playwright's own Node, which installs Chrome, needs it.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN apt-get update \
    && apt-get install -y --no-install-recommends libatomic1 \
    && /opt/venv/bin/playwright install --with-deps --no-shell chromium \
    && rm -rf /var/lib/apt/lists/* \
    && chmod -R a+rX /opt/ms-playwright
# Chrome's managed policy: WebRTC sends no UDP outside a proxy, so a page
# cannot learn the container's own address around the user's NodeMaven
# session (T28; cos_agent/browser.py). It is a policy file because the
# command-line switch for it (--force-webrtc-ip-handling-policy) changed
# nothing in this Chrome: with it, Chrome still sent STUN requests over UDP.
# This directory is the one Chrome for Testing reads. smoke/webrtc_probe.py
# checks it in the built image.
RUN mkdir -p /etc/opt/chrome_for_testing/policies/managed \
    && echo '{"WebRtcIPHandling": "disable_non_proxied_udp"}' > /etc/opt/chrome_for_testing/policies/managed/webrtc.json
COPY cos_agent /app/cos_agent
ARG COS_IMAGE_TAG=unreleased
# LITELLM_LOCAL_MODEL_COST_MAP: LiteLLM otherwise fetches its model price
# list from the internet at import, which the container cannot reach; the
# app's own price table is the shell's (design-v3 1.3).
# HOME=/tmp: the agent user has no home directory, and Chrome's crash
# reporter wants a writable one. Without it, on a native amd64 host, Chrome
# died at launch with SIGTRAP ("chrome_crashpad_handler: --database is
# required"). /tmp is the one place the container may write.
ENV PATH=/opt/venv/bin:$PATH \
    HOME=/tmp \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    LITELLM_LOCAL_MODEL_COST_MAP=True \
    COS_IMAGE_TAG=$COS_IMAGE_TAG
LABEL org.opencontainers.image.title="chief-of-staff-agent" \
      org.opencontainers.image.version=$COS_IMAGE_TAG \
      org.opencontainers.image.source="https://github.com/akshayDev17/chief-of-staff"
WORKDIR /app
USER agent
EXPOSE 8080
CMD ["python", "-m", "cos_agent.server"]

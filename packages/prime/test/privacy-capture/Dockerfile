FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c
RUN apt-get update && apt-get install -y --no-install-recommends \
    dnsmasq-base iproute2 iptables strace tcpdump git ca-certificates python3-venv \
    && rm -rf /var/lib/apt/lists/* \
    && ! command -v fd && ! command -v fdfind && ! command -v rg
WORKDIR /repo
COPY manifests/ ./
RUN npm ci --ignore-scripts --include=dev --include=optional --workspace=@peterkc/prime-agent --no-audit --no-fund
COPY built/ ./
# Hydrated catalog shards can have 0600 modes in the build context.
RUN chmod -R a+rX packages/ai/dist/providers/data
COPY kernel-requirements.txt /tmp/kernel-requirements.txt
# Install only wheels pinned by the workspace's runtime/uv.lock; do not resolve transitive dependencies.
RUN python3 -m venv /opt/kernel-venv \
    && /opt/kernel-venv/bin/pip --disable-pip-version-check install --no-deps --require-hashes --only-binary=:all: -r /tmp/kernel-requirements.txt \
    && /opt/kernel-venv/bin/pip --disable-pip-version-check check \
    && printf '/repo/packages/prime/runtime/src\n' > "$(/opt/kernel-venv/bin/python -c 'import sysconfig; print(sysconfig.get_path("purelib"))')/prime-runtime.pth" \
    && rm /tmp/kernel-requirements.txt
COPY run.mjs /capture/run.mjs
RUN mkdir /capture-home /capture-agent /capture-work && chown node:node /capture-home /capture-agent /capture-work
WORKDIR /capture-work

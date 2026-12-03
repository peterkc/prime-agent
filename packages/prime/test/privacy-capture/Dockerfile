FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c
RUN apt-get update && apt-get install -y --no-install-recommends \
    dnsmasq-base iproute2 iptables strace tcpdump git ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && ! command -v fd && ! command -v fdfind && ! command -v rg
WORKDIR /repo
COPY manifests/ ./
RUN npm ci --ignore-scripts --omit=dev --workspace=@peterkc/prime-agent --no-audit --no-fund
COPY built/ ./
COPY run.mjs /capture/run.mjs
RUN mkdir /capture-home /capture-agent /capture-work && chown node:node /capture-home /capture-agent /capture-work
WORKDIR /capture-work

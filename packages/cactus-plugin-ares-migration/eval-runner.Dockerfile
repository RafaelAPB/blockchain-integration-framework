# Self-contained experiment runner image for @hyperledger-cacti/cactus-plugin-ares-migration.
#
# Bundles the exact pinned toolchain expected by `scripts/eval-bun/eval.ts`:
#   - Node.js 24.22.1 (CAMPAIGN_NODE_VERSION in setup.ts, with native C secp256k1)
#   - Bun 1.4.4 (campaign orchestrator CLI)
#   - Foundry 1.5.1 (`forge` + `anvil` at $HOME/.foundry/bin and on PATH)
#   - Cached Solidity compiler 0.8.20 ($HOME/.svm) + precompiled contracts in dist/foundry/out
#   - Python 3.14.6 virtualenv at /opt/cacti/local/venv with pinned scripts/eval/requirements.txt
#
# Build from the Cacti repository root (BuildKit pairs eval-runner.Dockerfile.dockerignore automatically):
#
#   DOCKER_BUILDKIT=1 docker build \
#     -f packages/cactus-plugin-ares-migration/eval-runner.Dockerfile \
#     -t cacti-ares-eval-runner .
#
# Verify setup & run smoke block:
#
#   docker run --rm cacti-ares-eval-runner setup --smoke
#
# Run or resume a campaign with reports persisted on the host:
#
#   mkdir -p local/reports/docker-campaign
#   docker run --rm --init=false \
#     --user "$(id -u):$(id -g)" \
#     -v /var/run/docker.sock:/var/run/docker.sock \
#     -v "$(pwd)/local/reports:/opt/cacti/local/reports" \
#     cacti-ares-eval-runner \
#     run --report-dir /opt/cacti/local/reports/docker-campaign \
#     --experiment 1 --ledger evm-evm --chunk-minutes 30
#
# Render CSV tables, extrapolations, PDF/PNG frames, and paper tables:
#
#   docker run --rm --user "$(id -u):$(id -g)" \
#     -v "$(pwd)/local/reports:/opt/cacti/local/reports" \
#     cacti-ares-eval-runner \
#     render --report-dir /opt/cacti/local/reports/docker-campaign

ARG PYTHON_IMAGE=python:3.14.6-slim-bookworm@sha256:4c92ffcde4dd6f1ff72a24518f49fd4990b27134987dfa31a733badde66df9f8

# ========= BUILDER =========
FROM ${PYTHON_IMAGE} AS builder

ARG DEBIAN_FRONTEND=noninteractive

ARG NODE_VERSION=24.22.1
ARG NODE_SHA256_AMD64=6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6
ARG NODE_SHA256_ARM64=dbabf7a1cbf947e6059ffad2c27b80041db97dea1e553b62afdee7f13fca336e

ARG BUN_VERSION=1.4.4
ARG BUN_SHA256_AMD64=bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c
ARG BUN_SHA256_ARM64=baa6bb36f51d6e58561e02bbea825038a9df454f673d6d776e8bbf86f8c7850e

ARG FOUNDRY_VERSION=1.5.1
ARG FOUNDRY_SHA256_AMD64=73640b01bd9ed29fdb4965085099371f8cf0dbbec3e2086cf54564efc4dcfe88
ARG FOUNDRY_SHA256_ARM64=cccf28bdf202289e837a9e21ed213b2b80dc1e806e12f1717bc98a44315c331e

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    g++ \
    git \
    make \
    unzip \
    xz-utils \
    && rm -rf /var/lib/apt/lists/*

# Install pinned Node.js
RUN ARCH="$(dpkg --print-architecture)" && \
    case "${ARCH}" in \
      amd64) NODE_ARCH="x64"; NODE_SHA256="${NODE_SHA256_AMD64}" ;; \
      arm64) NODE_ARCH="arm64"; NODE_SHA256="${NODE_SHA256_ARM64}" ;; \
      *) echo "Unsupported architecture: ${ARCH}" >&2; exit 1 ;; \
    esac && \
    mkdir -p /opt/node && \
    curl -fsSL -o /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz" && \
    echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - && \
    tar -xJf /tmp/node.tar.xz -C /opt/node --strip-components=1 && \
    rm -f /tmp/node.tar.xz

# Install pinned Bun
RUN ARCH="$(dpkg --print-architecture)" && \
    case "${ARCH}" in \
      amd64) BUN_ARCH="x64"; BUN_SHA256="${BUN_SHA256_AMD64}" ;; \
      arm64) BUN_ARCH="aarch64"; BUN_SHA256="${BUN_SHA256_ARM64}" ;; \
      *) echo "Unsupported architecture: ${ARCH}" >&2; exit 1 ;; \
    esac && \
    mkdir -p /opt/bun/bin && \
    curl -fsSL -o /tmp/bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-${BUN_ARCH}.zip" && \
    echo "${BUN_SHA256}  /tmp/bun.zip" | sha256sum -c - && \
    unzip -q /tmp/bun.zip -d /tmp/bun-extract && \
    mv "/tmp/bun-extract/bun-linux-${BUN_ARCH}/bun" /opt/bun/bin/bun && \
    chmod 0755 /opt/bun/bin/bun && \
    ln -s /opt/bun/bin/bun /opt/bun/bin/bunx && \
    rm -rf /tmp/bun.zip /tmp/bun-extract

# Install pinned Foundry (forge + anvil at $HOME/.foundry/bin, matching local-evm-node.ts)
ENV HOME=/home/ares
RUN ARCH="$(dpkg --print-architecture)" && \
    case "${ARCH}" in \
      amd64) FOUNDRY_ARCH="amd64"; FOUNDRY_SHA256="${FOUNDRY_SHA256_AMD64}" ;; \
      arm64) FOUNDRY_ARCH="arm64"; FOUNDRY_SHA256="${FOUNDRY_SHA256_ARM64}" ;; \
      *) echo "Unsupported architecture: ${ARCH}" >&2; exit 1 ;; \
    esac && \
    mkdir -p /home/ares/.foundry/bin && \
    curl -fsSL -o /tmp/foundry.tar.gz "https://github.com/foundry-rs/foundry/releases/download/v${FOUNDRY_VERSION}/foundry_v${FOUNDRY_VERSION}_linux_${FOUNDRY_ARCH}.tar.gz" && \
    echo "${FOUNDRY_SHA256}  /tmp/foundry.tar.gz" | sha256sum -c - && \
    tar -xzf /tmp/foundry.tar.gz -C /home/ares/.foundry/bin && \
    chmod 0755 /home/ares/.foundry/bin/* && \
    rm -f /tmp/foundry.tar.gz

ENV PATH="/opt/node/bin:/opt/bun/bin:/home/ares/.foundry/bin:${PATH}"

# Build the campaign Python virtualenv at /opt/cacti/local/venv (defaultPython in process.ts)
COPY packages/cactus-plugin-ares-migration/scripts/eval/requirements.txt /tmp/requirements.txt
RUN python3 -m venv /opt/cacti/local/venv && \
    /opt/cacti/local/venv/bin/pip install --no-cache-dir -r /tmp/requirements.txt && \
    rm -f /tmp/requirements.txt

# Copy filtered workspace context (scoped via eval-runner.Dockerfile.dockerignore)
WORKDIR /opt/cacti
COPY . /opt/cacti

# Install focused Yarn 4 workspaces and discard archive cache
RUN node .yarn/releases/yarn-4.13.0.cjs workspaces focus \
      @hyperledger-cacti/cactus \
      @hyperledger-cacti/cactus-common \
      @hyperledger-cacti/cactus-core-api \
      @hyperledger-cacti/cactus-plugin-bungee-hermes \
      @hyperledger-cacti/cactus-plugin-ares-migration && \
    rm -rf .yarn/cache .yarn/install-state.gz

# Ensure native libsecp256k1 addon is compiled (required on linux/arm64 where no prebuild ships)
RUN SECP_DIR="$(node -p 'fs.realpathSync("packages/cactus-plugin-ares-migration/node_modules/secp256k1")')" && \
    ln -sf /opt/node/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js /opt/node/bin/node-gyp && \
    (cd "${SECP_DIR}" && PATH="$(pwd)/../node_modules/.bin:${PATH}" node ../node_modules/node-gyp-build/bin.js) && \
    node -e 'require("./packages/cactus-plugin-ares-migration/node_modules/secp256k1/bindings")'

# Compile workspace TypeScript dependencies and cactus-plugin-ares-migration
# (keeping bungee-hermes view-model output byte-identical so codeFingerprint matches)
RUN TSC="$(pwd)/packages/cactus-plugin-ares-migration/node_modules/typescript/bin/tsc" && \
    node "${TSC}" -p packages/cactus-common/tsconfig.json && \
    node "${TSC}" -p packages/cactus-core-api/tsconfig.json && \
    node -e 'const fs = require("fs"); fs.writeFileSync("packages/cactus-plugin-bungee-hermes/tsconfig.vm.json", JSON.stringify({ extends: "../../tsconfig.base.json", compilerOptions: { incremental: false, outDir: "./dist/lib/", declarationDir: "dist/lib", resolveJsonModule: true, allowJs: false, skipLibCheck: true, rootDir: "./src/", moduleResolution: "Node" }, files: ["src/main/typescript/view-model.ts"] }, null, 2));' && \
    (cd packages/cactus-plugin-bungee-hermes && node "${TSC}" -p tsconfig.vm.json && rm -f tsconfig.vm.json) && \
    node "${TSC}" -p packages/cactus-plugin-ares-migration/tsconfig.json && \
    rm -rf .build-cache

# Compile Solidity contracts and populate offline solc 0.8.20 cache under /home/ares/.svm
RUN cd packages/cactus-plugin-ares-migration && \
    bash scripts/compile-contracts.sh && \
    forge compiler resolve --json

# ========= RUNTIME =========
FROM ${PYTHON_IMAGE} AS runtime

ARG DEBIAN_FRONTEND=noninteractive
ARG VCS_REF=""
ARG ARES_EXPERIMENTS=""
ARG ARES_RUNS=""

LABEL org.opencontainers.image.title="Hyperledger Cacti Ares Experiment Runner" \
      org.opencontainers.image.description="Self-contained evaluation runner for @hyperledger-cacti/cactus-plugin-ares-migration (Node.js, Bun, Foundry Anvil/Forge, solc 0.8.20, Python matplotlib)." \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.revision="${VCS_REF}"

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    fonts-liberation \
    fonts-stix \
    fonts-urw-base35 \
    git \
    procps \
    tini \
    && rm -rf /var/lib/apt/lists/* && \
    groupadd --gid 1000 ares && \
    useradd --uid 1000 --gid 1000 --create-home --home-dir /home/ares --shell /bin/bash ares

COPY --from=builder /opt/node /usr/local
COPY --from=builder /opt/bun/bin/bun /usr/local/bin/bun
COPY --from=builder --chown=ares:ares /home/ares/.foundry /home/ares/.foundry
COPY --from=builder --chown=ares:ares /home/ares/.svm /home/ares/.svm
COPY --from=builder --chown=ares:ares /opt/cacti /opt/cacti

ENV HOME=/home/ares \
    PATH="/usr/local/bin:/home/ares/.foundry/bin:${PATH}" \
    NODE_OPTIONS="--max-old-space-size=4096" \
    MPLCONFIGDIR=/opt/cacti/local/mplconfig \
    PYTHONUNBUFFERED=1 \
    TZ=Etc/UTC \
    ARES_EXPERIMENTS="${ARES_EXPERIMENTS}" \
    ARES_RUNS="${ARES_RUNS}"

# Prepare writable report/cache directories for both default `ares` and arbitrary `--user uid:gid`,
# pre-warm matplotlib font cache, and verify all six `eval.ts setup` checks pass.
RUN chmod 0755 /opt/cacti/packages/cactus-plugin-ares-migration/scripts/eval/docker-entrypoint.sh && \
    ln -s /usr/local/bin/bun /usr/local/bin/bunx && \
    ln -s /opt/cacti/.yarn/releases/yarn-4.13.0.cjs /usr/local/bin/yarn && \
    mkdir -p /opt/cacti/local/mplconfig /opt/cacti/local/reports/eval /home/ares/.foundry/anvil/tmp && \
    /opt/cacti/local/venv/bin/python -c "import matplotlib.pyplot" && \
    chown -R ares:ares /home/ares /opt/cacti/local && \
    chmod -R a+rX /home/ares /opt/cacti/local/venv /opt/cacti/local/mplconfig && \
    chmod 1777 /opt/cacti/local/mplconfig /home/ares/.foundry/anvil/tmp && \
    chmod -R 0777 /opt/cacti/local/reports && \
    su ares -c "cd /opt/cacti/packages/cactus-plugin-ares-migration && bun run scripts/eval-bun/eval.ts setup --report-dir /tmp/ares-setup-check" && \
    rm -rf /tmp/ares-setup-check

WORKDIR /opt/cacti/packages/cactus-plugin-ares-migration
USER ares

ENTRYPOINT ["/usr/bin/tini", "--", "/opt/cacti/packages/cactus-plugin-ares-migration/scripts/eval/docker-entrypoint.sh"]
CMD []

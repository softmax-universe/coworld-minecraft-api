# syntax=docker/dockerfile:1
# The minecraft-api eval image: one container that runs one cogent eval and
# exits. See README.md beside this file. Build from the repo root, with the
# client submodule (and its own SteelMC submodule) checked out:
#
#   git submodule update --init --recursive client
#   docker build --platform linux/amd64 -f evals/Dockerfile -t minecraft-api-eval .
#
# Everything an eval needs is fetched here, so an eval downloads nothing.

# softmax-invite, from the client submodule (client/SOFTMAX.md says what it
# needs). It is built on Amazon Linux 2023 because the final image is that,
# and the binary links the C library it was built against.
FROM amazonlinux:2023 AS invite
RUN dnf install -y gcc gcc-c++ cmake make perl tar gzip && dnf clean all
ENV RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo PATH=/opt/cargo/bin:$PATH
COPY client/rust-toolchain.toml /src/client/rust-toolchain.toml
# Only the pinned compiler: the file also lists clippy, rustfmt and
# rust-analyzer, which a build does not use. RUSTUP_TOOLCHAIN below keeps
# rustup from fetching them.
RUN channel="$(sed -n 's/^channel = "\(.*\)"/\1/p' /src/client/rust-toolchain.toml)" \
 && curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain "$channel"
COPY client /src/client
WORKDIR /src/client
RUN --mount=type=cache,target=/opt/cargo/registry \
    --mount=type=cache,target=/opt/cargo/git \
    --mount=type=cache,target=/src/client/target \
    export RUSTUP_TOOLCHAIN="$(sed -n 's/^channel = "\(.*\)"/\1/p' rust-toolchain.toml)" \
 && cargo build --release --locked -p pomme-softmax --bin softmax-invite \
 && mkdir /out && cp target/release/softmax-invite /out/softmax-invite

# The eval code's npm dependencies. They are plain JavaScript, so the
# modules installed here run on the final image.
# Node.js 24: the CraftMax gateway's AIDE SDK needs it.
FROM node:24-bookworm-slim AS node
WORKDIR /app/evals
COPY evals/package.json evals/package-lock.json ./
RUN npm ci --omit=dev

# The Paper server and its plugins, as ../server/fetch.sh downloads them for
# the live server. A server that starts for the first time downloads two more
# things, and both are fetched here instead, so no server runs in this build:
# fetch-libraries.sh downloads the libraries AuthMe loads, pinned in
# ../server/authme-libraries.lock, and Paper's patch-only mode downloads and
# patches the Minecraft server jar and exits. evals/dev/start-offline.sh
# checks the result: it starts the server from this template with no network.
# install-connector.sh adds the CraftMax gateway, which the helper suite runs
# beside the server: the checksum-pinned released package and its dependencies.
FROM amazoncorretto:25 AS template
RUN dnf install -y tar gzip nodejs24 nodejs24-npm && dnf clean all
COPY server /src/server
RUN /src/server/fetch.sh /opt/eval/template \
 && /src/server/fetch-libraries.sh /opt/eval/template \
 && /src/server/install-connector.sh /opt/eval/template
# The limit fails the build if the patching ever hangs; it takes about a minute.
RUN cd /opt/eval/template \
 && timeout 600 java -Dpaperclip.patchonly=true -jar paper.jar \
 && touch .ready

FROM amazoncorretto:25
RUN echo 'eval:x:10001:10001:eval:/home/eval:/sbin/nologin' >> /etc/passwd \
 && echo 'eval:x:10001:' >> /etc/group \
 && mkdir -p /home/eval && chown 10001:10001 /home/eval
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=template /opt/eval/template /opt/eval/template
COPY --from=invite /out/softmax-invite /usr/local/bin/softmax-invite
COPY --from=node /app/evals/node_modules /app/evals/node_modules
COPY evals/package.json evals/*.mjs /app/evals/
COPY evals/dev /app/evals/dev
ENV EVAL_SERVER_TEMPLATE=/opt/eval/template
# By number, so that a pod that must not run as root can check it.
USER 10001:10001
WORKDIR /app/evals
# The eval's Minecraft server. The platform's port 443 points here.
EXPOSE 25565
ENTRYPOINT ["node", "/app/evals/run.mjs"]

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
FROM node:22-bookworm-slim AS node
WORKDIR /app/evals
COPY evals/package.json evals/package-lock.json ./
RUN npm ci --omit=dev

# The Paper server and its plugins, as ../server/fetch.sh downloads them for
# the live server. Two things are still downloaded when a server first
# starts: Paper fetches and patches the Minecraft server jar, and AuthMe
# fetches its libraries from Maven Central into libraries/. So the server is
# started once here and stopped as soon as it is up, and the world, logs and
# accounts that start made are deleted again.
FROM amazoncorretto:25 AS template
RUN dnf install -y tar gzip && dnf clean all
COPY server /src/server
RUN <<'EOF'
set -eu
/src/server/fetch.sh /opt/eval/template
cd /opt/eval/template
MC_HEAP=1G ./start.sh > /tmp/first-start.log 2>&1 &
server=$!
for try in $(seq 450); do
  if grep -q 'Done (' /tmp/first-start.log || ! kill -0 $server 2>/dev/null; then break; fi
  sleep 2
done
# Ask the server to stop, then force it: its shutdown can hang (seen when the image is built
# under emulation), and everything it would save is deleted below anyway.
kill $server 2>/dev/null || true
for try in $(seq 30); do
  kill -0 $server 2>/dev/null || break
  sleep 2
done
kill -9 $server 2>/dev/null || true
wait $server || true
if ! grep -q 'Done (' /tmp/first-start.log || grep -q 'Could not load plugin' /tmp/first-start.log; then
  tail -80 /tmp/first-start.log
  exit 1
fi
rm -rf world world_nether world_the_end logs plugins/AuthMe/authme.db eula.txt usercache.json
cp -R /src/server/config/. .
touch .ready
EOF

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
USER eval
WORKDIR /app/evals
# The eval's Minecraft server. The platform's port 443 points here.
EXPOSE 25565
ENTRYPOINT ["node", "/app/evals/run.mjs"]

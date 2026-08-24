# lazymc — the sleep/wake proxy that owns the public game port.
#
# Same binary and version the AWS side runs (starting.cc's per-tenant doorman,
# now the shared router), so behaviour is identical to a stack that has been in
# production since 2026-07. Only the start shim differs: there it starts an EC2
# instance, here it asks the waker sidecar to start a container.
FROM debian:bookworm-slim

ARG LAZYMC_VERSION=v0.2.11

# curl is not just a build tool here — start-server.sh uses it at runtime to
# talk to the waker, so it stays in the image.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/* \
 && case "$(uname -m)" in \
      aarch64) asset="linux-aarch64" ;; \
      x86_64)  asset="linux-x64" ;; \
      *) echo "no lazymc release for $(uname -m)" >&2; exit 1 ;; \
    esac \
 && curl -fsSL -o /usr/local/bin/lazymc \
      "https://github.com/timvisee/lazymc/releases/download/${LAZYMC_VERSION}/lazymc-${LAZYMC_VERSION}-${asset}" \
 && chmod +x /usr/local/bin/lazymc \
 && lazymc --version

COPY start-server.sh /opt/lazymc/start-server.sh
RUN chmod +x /opt/lazymc/start-server.sh

# lazymc reads ./lazymc.toml from its working directory. The file is bind-mounted
# read-only from the repo (source of truth); the DIRECTORY stays writable so
# nothing in lazymc can trip over a read-only cwd.
WORKDIR /etc/lazymc
ENTRYPOINT ["lazymc", "start"]

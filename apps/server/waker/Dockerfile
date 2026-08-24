# waker — the only thing in the sleep/wake path that holds the docker socket.
#
# Deliberately split from lazymc: lazymc parses packets straight off the public
# internet, and the docker socket is root-equivalent on this host. Here the
# internet-facing process can only ask "please wake the server"; the process that
# can actually start containers has no port reachable from outside the box.
FROM node:22-alpine

# docker CLI only (no compose): the waker starts and stops an EXISTING container.
# Creating/recreating it stays with scripts/deploy.sh on the host, which is the
# one place that already knows the project directory and the mod pinning rules.
RUN apk add --no-cache docker-cli

COPY server.js /opt/waker/server.js
WORKDIR /opt/waker

# Root because /var/run/docker.sock is root:docker on the host and the numeric
# group differs per distro; the container has no listener of its own beyond the
# loopback-published control port.
USER root
CMD ["node", "/opt/waker/server.js"]

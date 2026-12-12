# The service: the poller, the management page, the reviewer, the poster - one container.
#
# The review runs here as a child process, so what the review needs is in this image: pi's client, bubblewrap for the
# fallback boundary, ripgrep and fd for the agent's search tools. The boundary itself is the container's runtime (gVisor by
# default, `docker run --runtime=runsc`); bubblewrap is the fence inside a plain container, and it must be installed for the
# review to run at all - the review refuses to run unfenced.
#
# No Docker CLI and no socket: the review is a child process, and the fence is bubblewrap or runsc, both invoked directly.

FROM node:24-bookworm-slim

# uidmap is for rootless runsc: without newuidmap/newgidmap a sandbox started by an unprivileged user fails with
# "newuidmap: executable file not found". The subuid range is what gives that user something to map.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git bubblewrap ripgrep fd-find ca-certificates uidmap \
 && apt-get clean && rm -rf /var/lib/apt/lists/*

RUN groupadd -g 10000 review \
 && useradd -u 10001 -g review -M -s /usr/sbin/nologin svc \
 && echo "svc:100000:65536" >> /etc/subuid \
 && echo "review:100000:65536" >> /etc/subgid \
 && mkdir -p /data /app && chown -R 10001:10000 /data /app

RUN npm i -g @earendil-works/pi-coding-agent \
 && command -v pi

WORKDIR /app
COPY package.json /app/package.json
COPY src /app/src

# Nothing here runs as root. One user for everything in this container: a second uid for the agent needs a privileged parent
# to drop to, and there is no root to do it - measured, spawn with a different uid throws EPERM. The agent's separation is the
# fence around it: bubblewrap's user namespace, or runsc's sandbox with the subuid range above.
# The volume has to belong to it: chown -R 10001:10000 /srv/ai-review/data

ENV AI_REVIEW_DATA=/data

USER 10001:10000

ENTRYPOINT ["node", "/app/src/service/main.mjs"]

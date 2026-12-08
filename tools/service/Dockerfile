# The service: the poller, the management page, the reviewer, the poster - one container.
#
# The review runs here as a child process, so what the review needs is in this image: pi's client, bubblewrap for the
# fallback boundary, ripgrep and fd for the agent's search tools. The boundary itself is the container's runtime (gVisor by
# default, `docker run --runtime=runsc`); bubblewrap is the fence inside a plain container, and it must be installed for the
# review to run at all - the review refuses to run unfenced.
#
# The Docker CLI is here for one thing: asking the daemon which runtime this container got, so the service can refuse to
# start when it was not started with the boundary it declares.

FROM node:24-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git bubblewrap ripgrep fd-find ca-certificates curl gnupg \
 && install -m 0755 -d /etc/apt/keyrings \
 && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
 && chmod a+r /etc/apt/keyrings/docker.asc \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $(. /etc/os-release && echo $VERSION_CODENAME) stable" \
      > /etc/apt/sources.list.d/docker.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends docker-ce-cli \
 && apt-get clean && rm -rf /var/lib/apt/lists/*

RUN npm i -g @earendil-works/pi-coding-agent \
 && command -v pi

WORKDIR /app
COPY package.json /app/package.json
COPY src /app/src

# Nothing here runs as root. Two users and one group:
#   svc    10001  the poller, the poster, the admin page - it owns the secrets on /data
#   agent  10002  the review agent - a different uid, so the secrets are unreadable to it by uid and mode alone, and the
#                 shared group is what lets it write the two files it is supposed to write.
# The volume has to belong to svc: chown -R 10001:10000 /srv/ai-review/data
RUN groupadd -g 10000 review \
 && useradd -u 10001 -g review -M -s /usr/sbin/nologin svc \
 && useradd -u 10002 -g review -M -s /usr/sbin/nologin agent \
 && mkdir -p /data /app && chown -R 10001:10000 /data /app

ENV AI_REVIEW_DATA=/data
ENV AI_REVIEW_AGENT_UID=10002

USER 10001:10000

ENTRYPOINT ["node", "/app/src/service/main.mjs"]

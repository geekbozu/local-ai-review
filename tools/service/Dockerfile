# The service: the poller, the management page, the poster.
#
# The review does not run here any more. It runs in its own container - `settings.image`, which carries pi, bubblewrap and
# ripgrep - started through the host's Docker socket, with the checkout and the run's /io mounted and nothing else. That
# container is where a pull request's code meets a model, so it is the one place that must not have the App key, the
# ledger, or a route to this process's admin port.
#
# This image needs three things beyond node: git to stage a pull request, the docker CLI to start that container, and the
# action's source to run the poster.

FROM node:24-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl gnupg \
 && install -m 0755 -d /etc/apt/keyrings \
 && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
 && chmod a+r /etc/apt/keyrings/docker.asc \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $(. /etc/os-release && echo $VERSION_CODENAME) stable" \
      > /etc/apt/sources.list.d/docker.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends docker-ce-cli \
 && apt-get clean && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json /app/package.json
COPY src /app/src

ENV AI_REVIEW_DATA=/data

ENTRYPOINT ["node", "/app/src/service/main.mjs"]

# The service: the poller, the management page, and the reviewer, in one container.
#
# The review runs inside this container as a child process, so everything a review needs lives here: git to stage a pull
# request, bubblewrap for the default boundary, ripgrep and fd for the agent's search tools, and the client the review
# spawns. There is no Docker socket and no sibling container: the three boundaries — none, bwrap, container — are chosen
# inside this image, and gVisor is a property of how this container is started (`docker run --runtime=runsc`), not
# something the service can arrange for itself.
#
# This is the same ingredient list as tools/eval/Dockerfile, on purpose: a sweep and a service review should differ in
# where the model lives, not in what the review runs on.

FROM node:24-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git bubblewrap ripgrep fd-find ca-certificates \
 && rm -rf /var/lib/apt/lists/*

RUN npm i -g @earendil-works/pi-coding-agent \
 && command -v pi

WORKDIR /app
COPY package.json /app/package.json
COPY src /app/src

# The default boundary is bubblewrap; `sandbox` in service.json picks none, bwrap or container.
ENV AI_REVIEW_DATA=/data

ENTRYPOINT ["node", "/app/src/service/main.mjs"]

# The service: a poller that starts review containers.
#
# It needs three things beyond node: git to stage a pull request, the docker CLI to start a sibling container for each
# review (through the mounted socket), and nothing else. The review itself runs in its own image — `settings.image` —
# so bubblewrap, gVisor and the model client are that image's problem, not this one's.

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
COPY src /app/src
COPY package.json /app/package.json

# The review image is mounted or built separately; this only needs to start it.
ENV AI_REVIEW_DATA=/data

ENTRYPOINT ["node", "/app/src/service/main.mjs"]

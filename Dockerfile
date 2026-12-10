# syntax=docker/dockerfile:1
# IssuePilot sandbox image: one task runs in one container of this image.
# Build:  docker build -t issuepilot .
# Behind an intercepting proxy, add:
#   --secret id=proxy-ca,src=<path-to-ca-bundle.pem>
# Run:    docker run --rm \
#           -e GITHUB_TOKEN=... \
#           -e ISSUEPILOT_MODEL=anthropic/claude-sonnet-4-5 \
#           -e ISSUEPILOT_API_KEY=... \
#           -v issuepilot-runs:/app/runs \
#           issuepilot run owner/repo#42

FROM node:24-slim

# git for clone/branch/push, gh for the GitHub API layer.
RUN apt-get update \
	&& apt-get install -y --no-install-recommends git gh \
	&& rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
# The optional CA is only mounted during npm ci: intercepting proxies need it
# to verify the registry, but no certificate should be baked into the image.
RUN --mount=type=secret,id=proxy-ca,target=/tmp/proxy-ca.pem,required=false \
	if [ -s /tmp/proxy-ca.pem ]; then export NODE_EXTRA_CA_CERTS=/tmp/proxy-ca.pem; fi && \
	npm ci --ignore-scripts

COPY src/ src/
COPY tsconfig.json vitest.config.ts ./

# Run as an unprivileged user; the agent works inside /app only.
RUN useradd --create-home pilot && chown -R pilot:pilot /app
USER pilot

ENTRYPOINT ["node", "src/cli.ts"]
CMD ["--help"]

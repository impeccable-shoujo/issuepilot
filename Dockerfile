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

# git for clone/branch/push, gh for the GitHub API layer. A C toolchain is
# needed because uv may select a newer Python whose wheels are not published
# yet, forcing some dependencies to build from source in the evidence tree.
RUN apt-get update \
	&& apt-get install -y --no-install-recommends git gh ca-certificates python3 python-is-python3 gcc libc6-dev \
	&& rm -rf /var/lib/apt/lists/*

# uv resolves each repo's own Python and dependencies at verification time.
# A pinned binary is copied in rather than installed at build time so the build
# does not depend on reaching an external package index.
COPY vendor/uv /usr/local/bin/uv
RUN chmod 755 /usr/local/bin/uv

# git and gh reach api.github.com at runtime, so the intercepting-proxy CA must
# be trusted beyond the build stage. It is a public trust anchor, not a secret;
# mount it only while building so no host path is needed when running.
RUN --mount=type=secret,id=proxy-ca,target=/tmp/proxy-ca.pem,required=false \
	if [ -s /tmp/proxy-ca.pem ]; then \
		cp /tmp/proxy-ca.pem /usr/local/share/ca-certificates/proxy-ca.crt && \
		update-ca-certificates; \
	fi

WORKDIR /app

COPY package.json package-lock.json ./
# The optional CA is mounted during npm ci to verify the registry through an
# intercepting proxy; the CA is baked into the system trust store above.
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

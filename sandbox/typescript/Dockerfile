# Runs drafted TypeScript checks. No network at run time; see src/sandbox.ts.
# Build from apps/worker: docker build -f sandbox/typescript/Dockerfile .
FROM node:22-slim
WORKDIR /opt/deps
RUN npm init -y >/dev/null && npm install --no-audit --no-fund vitest@3 fast-check@4 typescript@5 tsx@4
COPY bridge /opt/trueline
RUN cp -r /opt/trueline/node/trueline /opt/deps/node_modules/trueline
# the pipeline runner copies the code under test here as this user
RUN mkdir -p /work/subject && chown -R node /work
USER node
WORKDIR /work

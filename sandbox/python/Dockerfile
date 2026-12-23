# Runs drafted Python checks. No network at run time; see src/sandbox.ts.
# Build from apps/worker: docker build -f sandbox/python/Dockerfile .
FROM python:3.13-slim
RUN pip install --no-cache-dir pytest==8.* hypothesis==6.*
COPY bridge /opt/trueline
RUN useradd --create-home runner
# the pipeline runner copies the code under test here as this user
RUN mkdir -p /work/subject && chown -R runner /work
USER runner
WORKDIR /work

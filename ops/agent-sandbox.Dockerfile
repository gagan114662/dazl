# The image of the agent's disposable sandbox (ops/agent_sandbox.py). Nothing of Dazl is copied into it.
FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates iptables jq && rm -rf /var/lib/apt/lists/*

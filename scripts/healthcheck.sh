#!/usr/bin/env sh
set -eu

api="${API_URL:-http://localhost:3000}"
worker="${WORKER_URL:-http://localhost:3001}"
curl --fail --silent --show-error "$api/health"
printf '\n'
curl --fail --silent --show-error "$api/ready"
printf '\n'
curl --fail --silent --show-error "$worker/ready"
printf '\n'

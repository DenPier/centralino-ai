#!/usr/bin/env bash
set -euo pipefail

integration_postgres_port="${TEST_POSTGRES_PORT:-55432}"
integration_redis_port="${TEST_REDIS_PORT:-56379}"
POSTGRES_PORT="$integration_postgres_port" REDIS_PORT="$integration_redis_port" \
  docker compose up -d --force-recreate postgres redis
export DATABASE_URL="${TEST_DATABASE_URL:-postgres://voice_gateway:dev-postgres-password@127.0.0.1:${integration_postgres_port}/voice_gateway}"
export REDIS_URL="${TEST_REDIS_URL:-redis://127.0.0.1:${integration_redis_port}/1}"

for _ in $(seq 1 30); do
  if POSTGRES_PORT="$integration_postgres_port" REDIS_PORT="$integration_redis_port" \
       docker compose exec -T postgres pg_isready -U voice_gateway -d voice_gateway >/dev/null 2>&1 && \
     POSTGRES_PORT="$integration_postgres_port" REDIS_PORT="$integration_redis_port" \
       docker compose exec -T redis redis-cli ping >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

npm run db:migrate
npm run db:seed
RUN_INTEGRATION=true npx vitest run tests/integration --reporter=verbose

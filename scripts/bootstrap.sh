#!/usr/bin/env sh
set -eu

if [ ! -f .env ]; then
  cp .env.example .env
  echo "Created .env from development template"
fi
npm ci
docker compose up -d postgres redis
npm run db:migrate
npm run db:seed
echo "Bootstrap complete. Run npm run dev:api and npm run dev:worker, or docker compose up --build."

.PHONY: install dev up down logs migrate seed lint typecheck test test-integration check build health mvp e2e clean

install:
	npm ci

dev up:
	docker compose up --build

down:
	docker compose down

logs:
	docker compose logs -f api worker freeswitch mock-pbx

migrate:
	npm run db:migrate

seed:
	npm run db:seed

lint:
	npm run lint

typecheck:
	npm run typecheck

test:
	npm test

test-integration:
	npm run test:integration

check:
	npm run check

build:
	docker compose build

health:
	./scripts/healthcheck.sh

mvp:
	./scripts/mvp-check.sh

e2e:
	./scripts/e2e-handoff.sh

clean:
	docker compose down -v --remove-orphans
	rm -rf dist coverage

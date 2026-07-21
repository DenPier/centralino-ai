#!/usr/bin/env bash
set -euo pipefail

api="${API_URL:-http://localhost:3000}"
token="${INTERNAL_SERVICE_TOKEN:-dev-only-internal-service-token-change-me}"
call_id="mvp-$(date +%s)-$RANDOM"
correlation_id="$(node -e 'process.stdout.write(crypto.randomUUID())')"
auth=(-H "Authorization: Bearer $token" -H 'Content-Type: application/json')

curl -fsS "${auth[@]}" -X POST "$api/api/v1/internal/calls/events" -d "{
  \"tenant_id\":\"azienda-demo\",\"call_id\":\"$call_id\",
  \"correlation_id\":\"$correlation_id\",\"caller_id\":\"+393331234567\",
  \"called_number\":\"+390212345678\",\"source_trunk\":\"carrier_demo\",
  \"event_type\":\"incoming\",\"source\":\"freeswitch\",
  \"idempotency_key\":\"$correlation_id:incoming\",\"payload\":{}
}" >/dev/null

for event in ai_dialing ai_connected; do
  curl -fsS "${auth[@]}" -X POST "$api/api/v1/internal/calls/events" -d "{
    \"tenant_id\":\"azienda-demo\",\"call_id\":\"$call_id\",
    \"correlation_id\":\"$correlation_id\",\"event_type\":\"$event\",
    \"source\":\"worker\",\"idempotency_key\":\"$correlation_id:$event\",\"payload\":{}
  }" >/dev/null
done

resolved="$(curl -fsS -H 'Content-Type: application/json' \
  -H "Authorization: Bearer ${ROUTING_API_KEY:-dev-only-routing-api-key-change-me}" -X POST \
  "$api/api/v1/routing/resolve-destination" -d "{
    \"tenant_id\":\"azienda-demo\",\"call_id\":\"$call_id\",
    \"requested_person\":\"Mario Rossi\",\"caller_id\":\"+393331234567\"
  }")"
route_token="$(node -e 'const x=JSON.parse(process.argv[1]);if(x.status!=="resolved"||!x.route_token)process.exit(2);process.stdout.write(x.route_token)' "$resolved")"

handoff_body="{\"route_token\":\"$route_token\",\"call_id\":\"$call_id\",\"correlation_id\":\"$correlation_id\"}"
validated="$(curl -fsS "${auth[@]}" -H 'x-tenant-id: azienda-demo' -X POST \
  "$api/api/v1/internal/handoff/validate" -d "$handoff_body")"
node -e 'const x=JSON.parse(process.argv[1]);if(!x.authorized||x.routes[0].dial_string!=="201")process.exit(3)' "$validated"

status="$(curl -sS -o /dev/null -w '%{http_code}' "${auth[@]}" -H 'x-tenant-id: azienda-demo' \
  -X POST "$api/api/v1/internal/handoff/validate" -d "$handoff_body")"
test "$status" = 409

echo "MVP API verified: Mario resolved, technical route hidden until handoff, replay rejected."

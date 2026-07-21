#!/usr/bin/env bash
set -euo pipefail

api="${API_URL:-http://127.0.0.1:3000}"
service_token="${INTERNAL_SERVICE_TOKEN:-dev-only-internal-service-token-change-me}"
routing_key="${ROUTING_API_KEY:-dev-only-routing-api-key-change-me}"
esl_password="${FREESWITCH_ESL_PASSWORD:-dev-only-esl-password}"
person="${PERSON:-Mario Rossi}"
expected_event="${EXPECTED_EVENT:-}"
call_id="e2e-$(node -e 'process.stdout.write(crypto.randomUUID())')"
correlation_id="$(node -e 'process.stdout.write(crypto.randomUUID())')"
source_uuid="$(node -e 'process.stdout.write(crypto.randomUUID())')"
auth=(-H "Authorization: Bearer $service_token" -H 'Content-Type: application/json')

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

person_json="$(node -e 'process.stdout.write(JSON.stringify(process.argv[1]))' "$person")"
resolved="$(curl -fsS -H "Authorization: Bearer $routing_key" -H 'Content-Type: application/json' \
  -X POST "$api/api/v1/routing/resolve-destination" -d "{
    \"tenant_id\":\"azienda-demo\",\"call_id\":\"$call_id\",\"requested_person\":$person_json
  }")"
route_token="$(node -e '
  const value=JSON.parse(process.argv[1]);
  if(value.status!=="resolved" || typeof value.route_token!=="string") process.exit(2);
  process.stdout.write(value.route_token);
' "$resolved")"

docker exec ai-voice-gateway-freeswitch-1 /usr/bin/fs_cli \
  -H 127.0.0.1 -P 8021 -p "$esl_password" -x \
  "bgapi originate {origination_uuid=$source_uuid,handoff_requested=true,route_token=$route_token,call_id=$call_id,tenant_id=azienda-demo,correlation_id=$correlation_id,sip_h_X-Route-Token=$route_token}loopback/handoff/transfer_handler &park()" \
  >/dev/null

status=""
for _ in $(seq 1 30); do
  status="$(docker exec ai-voice-gateway-postgres-1 psql -U voice_gateway -d voice_gateway -Atc \
    "SELECT status FROM call_sessions WHERE external_call_id='$call_id'")"
  case "$status" in
    BRIDGED|COMPLETED|FAILED|CANCELLED) break ;;
  esac
  sleep 1
done

events="$(docker exec ai-voice-gateway-postgres-1 psql -U voice_gateway -d voice_gateway -Atc \
  "SELECT event_type FROM call_events WHERE call_session_id=(SELECT id FROM call_sessions WHERE external_call_id='$call_id') ORDER BY occurred_at")"
if ! grep -qx 'bridged' <<<"$events"; then
  printf 'E2E failed, status=%s, events:\n%s\n' "$status" "$events" >&2
  exit 1
fi
if [ -n "$expected_event" ] && ! grep -qx "$expected_event" <<<"$events"; then
  printf 'E2E did not observe expected event %s:\n%s\n' "$expected_event" "$events" >&2
  exit 1
fi

printf 'E2E handoff succeeded: person=%s call_id=%s status=%s\n' "$person" "$call_id" "$status"
printf '%s\n' "$events"

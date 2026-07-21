#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
suffix=$$
network="centralino-refer-check-$suffix"
gateway="centralino-refer-gateway-$suffix"
ai="centralino-refer-ai-$suffix"
carrier="centralino-refer-carrier-$suffix"
gateway_image="centralino/freeswitch:refer-check"
sipp_image="centralino/sipp:refer-check"
route_token=test_route_token_abcdefghijklmnopqrstuvwxyz
token_carrier=${REFER_TOKEN_CARRIER:-dual}
gateway_domain=${GATEWAY_SIP_DOMAIN:-voice-gateway.local}
refer_host=${REFER_HOST:-$gateway_domain}
expected_handoff=${EXPECTED_HANDOFF:-accepted}

case "$token_carrier" in
  header)
    route_param=
    expected_handoff_log='controlled handoff awaiting watched-header authorization'
    ;;
  dual)
    route_param=";x-route-token=$route_token"
    expected_handoff_log='controlled handoff accepted through fixed Refer-To parameter'
    ;;
  *)
    echo "fatal: REFER_TOKEN_CARRIER must be 'header' or 'dual'" >&2
    exit 64
    ;;
esac

case "$expected_handoff" in
  accepted) ;;
  rejected) expected_handoff_log='controlled handoff rejected' ;;
  *)
    echo "fatal: EXPECTED_HANDOFF must be 'accepted' or 'rejected'" >&2
    exit 64
    ;;
esac

cleanup() {
  docker rm -f "$carrier" "$ai" "$gateway" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

fail_with_logs() {
  echo "fatal: local REFER lab failed" >&2
  for container in "$gateway" "$ai" "$carrier"; do
    echo "--- $container ---" >&2
    docker logs "$container" >&2 2>/dev/null || true
  done
  exit 1
}

wait_healthy() {
  attempts=0
  while [ "$attempts" -lt 40 ]; do
    status=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$gateway")
    case "$status" in
      healthy) return 0 ;;
      unhealthy|exited|dead) fail_with_logs ;;
    esac
    attempts=$((attempts + 1))
    sleep 1
  done
  fail_with_logs
}

echo "Building the FreeSWITCH and SIPp lab images..."
docker build -q -t "$gateway_image" "$root/sip/freeswitch" >/dev/null
docker build -q -t "$sipp_image" "$root/tests/sipp" >/dev/null

docker network create "$network" >/dev/null

# SIPp must advertise its container address in Contact/SDP. The shell wrapper
# discovers it without relying on a fixed subnet that could collide on a host.
docker run -d --name "$ai" --network "$network" --network-alias elevenlabs-mock \
  -e ROUTE_TOKEN="$route_token" -e ROUTE_PARAM="$route_param" -e REFER_HOST="$refer_host" \
  -v "$root/tests/sipp:/scenarios:ro" --entrypoint sh "$sipp_image" -ec '
    set -- $(hostname -i)
    exec sipp -sf /scenarios/elevenlabs-refer-uas.xml -i "$1" -p 5090 \
      -key route_token "$ROUTE_TOKEN" \
      -key route_param "$ROUTE_PARAM" -key refer_host "$REFER_HOST" -m 1 -l 1 -nd
  ' >/dev/null

docker run -d --name "$gateway" --network "$network" --network-alias voice-gateway \
  -e SIP_DOMAIN="$gateway_domain" \
  -e ELEVENLABS_SIP_HOST=elevenlabs-mock \
  -e ELEVENLABS_SIP_PORT=5090 \
  -e ELEVENLABS_SIP_TARGET=agent \
  -e ELEVENLABS_SIP_PING_SECONDS=0 \
  -e PBX_SIP_HOST=127.0.0.1 \
  -e PBX_SIP_PING_SECONDS=0 \
  "$gateway_image" >/dev/null

wait_healthy

# Capture only the watched-header subclass inside the disposable container.
# The trace is asserted but never printed because it contains the dummy token.
docker exec -d "$gateway" sh -c '
  { printf "auth dev-only-change-me\n\n"; sleep 1; printf "event plain CUSTOM sofia::notify_watched_header\n\n"; sleep 20; } \
    | nc 127.0.0.1 8021 > /tmp/watched-header.esl
'
sleep 2

docker run -d --name "$carrier" --network "$network" \
  -v "$root/tests/sipp:/scenarios:ro" --entrypoint sh "$sipp_image" -ec '
    set -- $(hostname -i)
    exec sipp voice-gateway:5060 -sf /scenarios/incoming.xml -i "$1" -p 5060 \
      -s 390212345678 -m 1 -l 1 -nd
  ' >/dev/null

attempts=0
while [ "$attempts" -lt 20 ]; do
  if docker exec "$gateway" sh -c \
    "grep -q '$expected_handoff_log' /var/log/freeswitch/freeswitch.log"; then
    break
  fi
  ai_state=$(docker inspect --format '{{.State.Status}}:{{.State.ExitCode}}' "$ai")
  case "$ai_state" in exited:0) ;; exited:*) fail_with_logs ;; esac
  attempts=$((attempts + 1))
  sleep 1
done
[ "$attempts" -lt 20 ] || fail_with_logs

docker exec "$gateway" sh -ec "
  trace=/tmp/watched-header.esl
  grep -q 'Event-Subclass: sofia%3A%3Anotify_watched_header' \"\$trace\"
  grep -q 'SIP-Message: REFER%20' \"\$trace\"
  grep -q 'Header-Name: X-Route-Token' \"\$trace\"
  grep -q 'Header-Value: $route_token' \"\$trace\"
  grep -q 'Call-Direction: outbound' \"\$trace\"
  grep -q 'variable_sip_gateway_name: elevenlabs' \"\$trace\"
  grep -q 'variable_sip_watch_headers: X-Route-Token' \"\$trace\"
  grep -q 'variable_force_transfer_context: transfer_handler' \"\$trace\"
  a=\$(sed -n 's/^Other-Leg-Unique-ID: //p' \"\$trace\" | tail -1)
  call=\$(sed -n 's/^variable_call_id: //p' \"\$trace\" | tail -1)
  correlation=\$(sed -n 's/^variable_correlation_id: //p' \"\$trace\" | tail -1)
  [ -n \"\$a\" ] && [ \"\$a\" = \"\$call\" ] && [ \"\$a\" = \"\$correlation\" ]
" || fail_with_logs

if [ "$expected_handoff" = accepted ]; then
  docker exec -e EXPECTED_MODE="$token_carrier" "$gateway" sh -ec '
    park_uuid=$(fs_cli -p dev-only-change-me -x "show channels" \
      | awk -F, "\$10 == \"handoff\" && \$11 == \"park\" { print \$1; exit }")
    [ -n "$park_uuid" ]
    dump=$(fs_cli -p dev-only-change-me -x "uuid_dump $park_uuid")
    printf "%s\n" "$dump" | grep -q "variable_allow_watched_handoff: true"
    printf "%s\n" "$dump" | grep -q "variable_handoff_requested: true"
    printf "%s\n" "$dump" | grep -q "variable_transfer_source_uuid: $park_uuid"
    if [ "$EXPECTED_MODE" = header ]; then
      printf "%s\n" "$dump" | grep -q "variable_handoff_token_source: watched_header"
      ! printf "%s\n" "$dump" | grep -q "variable_route_token:"
    else
      printf "%s\n" "$dump" | grep -q "variable_route_token:"
    fi
  ' || fail_with_logs
fi

ai_exit=$(docker wait "$ai")
[ "$ai_exit" = 0 ] || fail_with_logs

if [ "$expected_handoff" = rejected ]; then
  if docker exec "$gateway" fs_cli -p dev-only-change-me -x 'show channels' \
    | grep -Eq ',handoff,park,'; then
    fail_with_logs
  fi
  docker rm -f "$carrier" >/dev/null 2>&1 || true
  echo "Local REFER to $refer_host rejected before park as expected."
  exit 0
fi

carrier_exit=$(docker wait "$carrier")
[ "$carrier_exit" = 0 ] || fail_with_logs

if docker exec "$gateway" sh -c \
  "grep -q 'controlled handoff rejected' /var/log/freeswitch/freeswitch.log"; then
  fail_with_logs
fi

echo "Local $token_carrier REFER watched, caller parked, and both SIPp dialogs completed."

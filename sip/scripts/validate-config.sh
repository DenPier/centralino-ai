#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
suffix=$$
network="centralino-sip-check-$suffix"
mock="centralino-mock-check-$suffix"
gateway="centralino-gateway-check-$suffix"
mock_image="centralino/mock-pbx:config-check"
gateway_image="centralino/freeswitch:config-check"

cleanup() {
  docker rm -f "$gateway" "$mock" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

wait_healthy() {
  container=$1
  attempts=0
  while [ "$attempts" -lt 40 ]; do
    status=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$container")
    case "$status" in
      healthy|running) return 0 ;;
      unhealthy|exited|dead)
        docker logs "$container" >&2 || true
        return 1
        ;;
    esac
    attempts=$((attempts + 1))
    sleep 1
  done
  docker logs "$container" >&2 || true
  echo "fatal: $container did not become healthy" >&2
  return 1
}

wait_channel_state() {
  container=$1
  uuid=$2
  expected=$3
  attempts=0
  while [ "$attempts" -lt 40 ]; do
    state=$(docker exec "$container" fs_cli -p dev-only-change-me \
      -x "uuid_exists $uuid" | tr -d '[:space:]')
    if [ "$state" = "$expected" ]; then
      return 0
    fi
    attempts=$((attempts + 1))
    sleep 1
  done
  echo "fatal: channel $uuid did not reach existence state $expected" >&2
  return 1
}

start_parked_pbx_leg() {
  uuid=$1
  docker exec "$gateway" fs_cli -p dev-only-change-me \
    -x "bgapi originate {origination_uuid=$uuid,originate_timeout=3}sofia/gateway/pbx/201 &park()" \
    | grep -q 'Job-UUID'
  wait_channel_state "$gateway" "$uuid" true
}

wait_channel_bridge() {
  uuid=$1
  attempts=0
  while [ "$attempts" -lt 40 ]; do
    bridge_uuid=$(docker exec "$gateway" fs_cli -p dev-only-change-me \
      -x "uuid_getvar $uuid bridge_uuid" | tr -d '[:space:]')
    if printf '%s\n' "$bridge_uuid" \
      | grep -Eq '^[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}$'; then
      return 0
    fi
    attempts=$((attempts + 1))
    sleep 1
  done
  echo "fatal: channel $uuid was not bridged by the private PBX context" >&2
  return 1
}

expect_cause() {
  extension=$1
  timeout=$2
  expected=$3
  output=$(docker exec "$gateway" fs_cli -p dev-only-change-me \
    -x "originate {originate_timeout=$timeout}sofia/gateway/pbx/$extension &park()" || true)
  echo "$output" | grep -q -- "-ERR $expected" || {
    echo "expected $extension to return $expected, got: $output" >&2
    return 1
  }
}

echo "Building FreeSWITCH gateway and mock PBX images..."
docker build -q -t "$gateway_image" "$root/sip/freeswitch" >/dev/null
docker build -q -t "$mock_image" "$root/sip/mock-pbx" >/dev/null

docker network create "$network" >/dev/null
docker run -d --name "$mock" --network "$network" --network-alias mock-pbx \
  -e MOCK_PBX_DELAY_MS=750 -e MOCK_PBX_NO_ANSWER_MS=10000 \
  "$mock_image" >/dev/null
docker run -d --name "$gateway" --network "$network" "$gateway_image" >/dev/null

wait_healthy "$mock"
wait_healthy "$gateway"

docker exec "$gateway" fs_cli -p dev-only-change-me -x 'sofia status' \
  | grep -q 'external.*RUNNING'
docker exec "$mock" fs_cli -p dev-mock-only-change-me -x 'sofia status' \
  | grep -q 'mock.*RUNNING'
docker exec "$gateway" fs_cli -p dev-only-change-me -x 'show codec' \
  | grep -q 'G.711 alaw'

expect_cause 202 3 USER_BUSY
expect_cause 203 1 NO_ANSWER
expect_cause 204 3 CALL_REJECTED
expect_cause 503 3 NORMAL_TEMPORARY_FAILURE

docker exec "$gateway" fs_cli -p dev-only-change-me \
  -x 'bgapi originate {originate_timeout=3}sofia/gateway/pbx/201 &park()' \
  | grep -q 'Job-UUID'
sleep 1
docker exec "$gateway" fs_cli -p dev-only-change-me -x 'show channels' \
  | grep -q 'sofia/external/201'
docker exec "$gateway" fs_cli -p dev-only-change-me -x 'hupall NORMAL_CLEARING' >/dev/null

# The connector transfer context is private and fail closed. An unmarked
# channel must be rejected; the same operation marked by the ESL control-plane
# may dial only through the bounded gateway/destination route.
unauthorized_uuid=10000000-0000-4000-8000-000000000001
start_parked_pbx_leg "$unauthorized_uuid"
docker exec "$gateway" fs_cli -p dev-only-change-me \
  -x "uuid_transfer $unauthorized_uuid 201 XML pbx-outbound" \
  | grep -q '^+OK'
wait_channel_state "$gateway" "$unauthorized_uuid" false

authorized_uuid=10000000-0000-4000-8000-000000000002
start_parked_pbx_leg "$authorized_uuid"
docker exec "$gateway" fs_cli -p dev-only-change-me \
  -x "uuid_setvar_multi $authorized_uuid voice_gateway_transfer_authorized=control-plane;voice_gateway_transfer_gateway=pbx" \
  | grep -q '^+OK'
docker exec "$gateway" fs_cli -p dev-only-change-me \
  -x "uuid_transfer $authorized_uuid 201 XML pbx-outbound" \
  | grep -q '^+OK'
wait_channel_bridge "$authorized_uuid"
authorization_after_bridge=$(docker exec "$gateway" fs_cli -p dev-only-change-me \
  -x "uuid_getvar $authorized_uuid voice_gateway_transfer_authorized" | tr -d '[:space:]')
if [ "$authorization_after_bridge" = 'control-plane' ]; then
  echo 'fatal: private PBX context did not consume its transfer authorization' >&2
  exit 1
fi
docker exec "$gateway" fs_cli -p dev-only-change-me -x 'hupall NORMAL_CLEARING' >/dev/null

if docker exec "$gateway" sh -c "grep -E '\[(ERR|CRIT)\]' /var/log/freeswitch/freeswitch.log"; then
  echo "fatal: gateway emitted ERR/CRIT during configuration check" >&2
  exit 1
fi
if docker exec "$mock" sh -c "grep -E '\[(ERR|CRIT)\]' /var/log/freeswitch/freeswitch.log"; then
  echo "fatal: mock PBX emitted ERR/CRIT during configuration check" >&2
  exit 1
fi

echo "FreeSWITCH configuration and mock outcomes validated."

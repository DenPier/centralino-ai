#!/bin/sh
set -eu

container=${FREESWITCH_CONTAINER:-voice-gateway-freeswitch}
password=${FREESWITCH_ESL_PASSWORD:-dev-only-change-me}

if [ "$#" -eq 0 ]; then
  exec docker exec -it "$container" fs_cli -p "$password"
fi

exec docker exec "$container" fs_cli -p "$password" -x "$*"

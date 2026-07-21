#!/bin/sh
set -eu

: "${FREESWITCH_ESL_PASSWORD:=dev-only-change-me}"
/usr/bin/fs_cli -H 127.0.0.1 -P 8021 -p "${FREESWITCH_ESL_PASSWORD}" -x status \
  | grep -q '^UP'

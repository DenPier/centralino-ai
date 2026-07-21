#!/bin/sh
set -eu

: "${MOCK_PBX_ESL_PASSWORD:=dev-mock-only-change-me}"
/usr/bin/fs_cli -H 127.0.0.1 -P 8021 -p "${MOCK_PBX_ESL_PASSWORD}" -x status \
  | grep -q '^UP'

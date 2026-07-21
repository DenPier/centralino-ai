#!/bin/sh
set -eu

: "${MOCK_PBX_ESL_PASSWORD:=dev-mock-only-change-me}"
export MOCK_PBX_ESL_PASSWORD

case "${MOCK_PBX_ESL_PASSWORD:-}" in
  ""|ClueCon|changeme|password)
    echo "fatal: set a non-default MOCK_PBX_ESL_PASSWORD" >&2
    exit 64
    ;;
  *'<'*|*'>'*|*'&'*|*'"'*)
    echo "fatal: MOCK_PBX_ESL_PASSWORD contains XML metacharacters" >&2
    exit 64
    ;;
esac

case "${MOCK_PBX_DELAY_MS:-}" in *[!0-9]*|"") echo "fatal: MOCK_PBX_DELAY_MS must be numeric" >&2; exit 64;; esac
case "${MOCK_PBX_NO_ANSWER_MS:-}" in *[!0-9]*|"") echo "fatal: MOCK_PBX_NO_ANSWER_MS must be numeric" >&2; exit 64;; esac

trap '/usr/bin/freeswitch -stop >/dev/null 2>&1 || true' TERM INT
/usr/bin/freeswitch -nc -nf -nonat &
pid=$!
wait "$pid"

#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
scenario=${1:-}
shift || true

usage() {
  echo "usage: $0 {incoming|refer-uas|200-uas|486-uas|timeout-uas|hangup} [options]" >&2
  echo "Set SIPP_BIN, SIP_HOST, SIP_PORT, SIP_LISTEN_IP, SIP_LISTEN_PORT, DID, ROUTE_TOKEN, REFER_HOST or REFER_TOKEN_CARRIER as needed." >&2
  exit 64
}

if [ -n "${SIPP_BIN:-}" ]; then
  sipp=$SIPP_BIN
elif command -v sipp >/dev/null 2>&1; then
  sipp=sipp
else
  echo "fatal: sipp not found; install Debian package sip-tester or build tests/sipp/Dockerfile" >&2
  exit 69
fi

host=${SIP_HOST:-127.0.0.1}
port=${SIP_PORT:-5060}
listen_ip=${SIP_LISTEN_IP:-0.0.0.0}
listen_port=${SIP_LISTEN_PORT:-5090}

case "$scenario" in
  incoming)
    did=${DID:-390212345678}
    exec "$sipp" "$host:$port" -sf "$script_dir/incoming.xml" -s "$did" -m 1 -l 1 "$@"
    ;;
  hangup)
    did=${DID:-390212345678}
    exec "$sipp" "$host:$port" -sf "$script_dir/caller-hangup.xml" -s "$did" -m 1 -l 1 "$@"
    ;;
  refer-uas)
    token=${ROUTE_TOKEN:-test_route_token_abcdefghijklmnopqrstuvwxyz}
    refer_host=${REFER_HOST:-voice-gateway.local}
    if [ "${#token}" -ne 43 ]; then
      echo "fatal: ROUTE_TOKEN must contain exactly 43 URL-safe characters" >&2
      exit 64
    fi
    case "$token" in
      *[!A-Za-z0-9_-]*)
        echo "fatal: ROUTE_TOKEN must contain only A-Z, a-z, 0-9, '_' or '-'" >&2
        exit 64
        ;;
    esac
    if [ "${#refer_host}" -gt 253 ] || ! printf '%s\n' "$refer_host" \
      | grep -Eq '^([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)*[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$'; then
      echo "fatal: REFER_HOST must be a valid DNS hostname" >&2
      exit 64
    fi
    case "${REFER_TOKEN_CARRIER:-header}" in
      header) route_param= ;;
      dual) route_param=";x-route-token=$token" ;;
      *)
        echo "fatal: REFER_TOKEN_CARRIER must be 'header' or 'dual'" >&2
        exit 64
        ;;
    esac
    exec "$sipp" -sf "$script_dir/elevenlabs-refer-uas.xml" -i "$listen_ip" -p "$listen_port" \
      -key route_token "$token" -key route_param "$route_param" -key refer_host "$refer_host" \
      -m 1 -l 1 "$@"
    ;;
  200-uas)
    exec "$sipp" -sf "$script_dir/uas-200.xml" -i "$listen_ip" -p "$listen_port" -m 1 -l 1 "$@"
    ;;
  486-uas)
    exec "$sipp" -sf "$script_dir/uas-busy-486.xml" -i "$listen_ip" -p "$listen_port" -m 1 -l 1 "$@"
    ;;
  timeout-uas)
    exec "$sipp" -sf "$script_dir/uas-timeout.xml" -i "$listen_ip" -p "$listen_port" -m 1 -l 1 "$@"
    ;;
  *) usage ;;
esac

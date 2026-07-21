#!/bin/sh
set -eu

# Runtime-only development fallbacks keep secrets out of image metadata. They
# are placeholders, never production credentials.
: "${FREESWITCH_ESL_PASSWORD:=dev-only-change-me}"
: "${ELEVENLABS_SIP_PASSWORD:=unused}"
: "${PBX_SIP_PASSWORD:=unused}"
export FREESWITCH_ESL_PASSWORD ELEVENLABS_SIP_PASSWORD PBX_SIP_PASSWORD

validate_token_value() {
  name="$1"
  value="$2"

  if [ -z "$value" ]; then
    echo "fatal: $name must not be empty" >&2
    exit 64
  fi

  # Environment values are expanded into FreeSWITCH XML. Reject the XML and
  # control characters that could change the generated configuration.
  case "$value" in
    *'<'*|*'>'*|*'&'*|*'"'*|*"'"*|*'
'*|*''*|*'	'*)
      echo "fatal: $name contains a character unsafe for XML configuration" >&2
      exit 64
      ;;
  esac
}

validate_boolean() {
  name="$1"
  value="$2"
  case "$value" in
    true|false) ;;
    *)
      echo "fatal: $name must be 'true' or 'false'" >&2
      exit 64
      ;;
  esac
}

validate_uint() {
  name="$1"
  value="$2"
  case "$value" in
    ""|*[!0-9]*)
      echo "fatal: $name must be an unsigned integer" >&2
      exit 64
      ;;
  esac
}

validate_token_value FREESWITCH_ESL_PASSWORD "${FREESWITCH_ESL_PASSWORD:-}"
validate_token_value SIP_DOMAIN "${SIP_DOMAIN:-}"
validate_token_value EXTERNAL_SIP_IP "${EXTERNAL_SIP_IP:-}"
validate_token_value EXTERNAL_RTP_IP "${EXTERNAL_RTP_IP:-}"
validate_token_value CARRIER_SIP_CIDR "${CARRIER_SIP_CIDR:-}"
validate_token_value ELEVENLABS_SIP_CIDR "${ELEVENLABS_SIP_CIDR:-}"
validate_token_value ELEVENLABS_SIP_HOST "${ELEVENLABS_SIP_HOST:-}"
validate_token_value ELEVENLABS_SIP_USERNAME "${ELEVENLABS_SIP_USERNAME:-}"
validate_token_value ELEVENLABS_SIP_PASSWORD "${ELEVENLABS_SIP_PASSWORD:-}"
validate_token_value ELEVENLABS_SIP_TARGET "${ELEVENLABS_SIP_TARGET:-}"
validate_token_value PBX_SIP_HOST "${PBX_SIP_HOST:-}"
validate_token_value PBX_SIP_USERNAME "${PBX_SIP_USERNAME:-}"
validate_token_value PBX_SIP_PASSWORD "${PBX_SIP_PASSWORD:-}"
validate_token_value DEMO_DID_REGEX "${DEMO_DID_REGEX:-}"
validate_token_value SIP_TLS_VERSION "${SIP_TLS_VERSION:-}"
validate_boolean SIP_TLS_ENABLED "${SIP_TLS_ENABLED:-false}"
validate_boolean ELEVENLABS_SIP_REGISTER "${ELEVENLABS_SIP_REGISTER:-false}"
validate_boolean PBX_SIP_REGISTER "${PBX_SIP_REGISTER:-false}"
validate_uint SIP_PORT "${SIP_PORT:-}"
validate_uint SIP_TLS_PORT "${SIP_TLS_PORT:-}"
validate_uint ELEVENLABS_SIP_PORT "${ELEVENLABS_SIP_PORT:-}"
validate_uint ELEVENLABS_SIP_PING_SECONDS "${ELEVENLABS_SIP_PING_SECONDS:-}"
validate_uint PBX_SIP_PORT "${PBX_SIP_PORT:-}"
validate_uint PBX_SIP_PING_SECONDS "${PBX_SIP_PING_SECONDS:-}"
validate_uint AI_ANSWER_TIMEOUT_SECONDS "${AI_ANSWER_TIMEOUT_SECONDS:-}"
validate_uint PBX_ANSWER_TIMEOUT_SECONDS "${PBX_ANSWER_TIMEOUT_SECONDS:-}"

case "${ELEVENLABS_SIP_TRANSPORT:-}" in udp|tcp|tls) ;; *) echo "fatal: invalid ELEVENLABS_SIP_TRANSPORT" >&2; exit 64;; esac
case "${PBX_SIP_TRANSPORT:-}" in udp|tcp|tls) ;; *) echo "fatal: invalid PBX_SIP_TRANSPORT" >&2; exit 64;; esac
case "${PBX_CALLER_ID_TYPE:-}" in none|pid|rpid) ;; *) echo "fatal: invalid PBX_CALLER_ID_TYPE" >&2; exit 64;; esac
case "${SIP_TLS_VERIFY_POLICY:-}" in none|in|out|all) ;; *) echo "fatal: invalid SIP_TLS_VERIFY_POLICY" >&2; exit 64;; esac
case "${ELEVENLABS_SRTP_MODE:-}" in default|forbidden|optional|mandatory) ;; *) echo "fatal: invalid ELEVENLABS_SRTP_MODE" >&2; exit 64;; esac
case "${PBX_SRTP_MODE:-}" in default|forbidden|optional|mandatory) ;; *) echo "fatal: invalid PBX_SRTP_MODE" >&2; exit 64;; esac
case "${CARRIER_SRTP_MODE:-}" in default|forbidden|optional|mandatory) ;; *) echo "fatal: invalid CARRIER_SRTP_MODE" >&2; exit 64;; esac

case "${FREESWITCH_ESL_PASSWORD}" in
  ClueCon|changeme|password)
    echo "fatal: refuse well-known FREESWITCH_ESL_PASSWORD" >&2
    exit 64
    ;;
esac

if [ "${#SIP_DOMAIN}" -gt 253 ] || ! printf '%s\n' "$SIP_DOMAIN" \
  | grep -Eq '^([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)*[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$'; then
  echo "fatal: SIP_DOMAIN must be a valid DNS hostname" >&2
  exit 64
fi

# SIP_DOMAIN is restricted to hostname characters; only dots are regex
# metacharacters. Export an escaped literal for exact dialplan comparisons.
HANDOFF_SIP_DOMAIN_REGEX=$(printf '%s' "$SIP_DOMAIN" | sed 's/\./\\./g')
export SIP_DOMAIN HANDOFF_SIP_DOMAIN_REGEX

trap '/usr/bin/freeswitch -stop >/dev/null 2>&1 || true' TERM INT

/usr/bin/freeswitch -nc -nf -nonat &
pid=$!
wait "$pid"

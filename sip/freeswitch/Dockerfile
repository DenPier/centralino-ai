FROM safarov/freeswitch:1.10.12

LABEL org.opencontainers.image.title="AI Voice Gateway FreeSWITCH"
LABEL org.opencontainers.image.description="Development FreeSWITCH B2BUA for the ElevenLabs voice gateway"

# These are intentionally non-secret development defaults. Override them from
# .env/Compose. Production must inject secrets and pin this base image by digest.
ENV SOUND_RATES="" \
    SOUND_TYPES="" \
    SIP_PORT="5060" \
    SIP_TLS_PORT="5061" \
    SIP_TLS_ENABLED="false" \
    SIP_TLS_VERIFY_POLICY="none" \
    SIP_TLS_VERSION="tlsv1.2" \
    SIP_DOMAIN="voice-gateway.local" \
    EXTERNAL_SIP_IP="auto" \
    EXTERNAL_RTP_IP="auto" \
    CARRIER_SIP_CIDR="127.0.0.1/32" \
    ELEVENLABS_SIP_CIDR="127.0.0.1/32" \
    ELEVENLABS_SIP_HOST="elevenlabs.invalid" \
    ELEVENLABS_SIP_PORT="5060" \
    ELEVENLABS_SIP_USERNAME="unused" \
    ELEVENLABS_SIP_REGISTER="false" \
    ELEVENLABS_SIP_TRANSPORT="udp" \
    ELEVENLABS_SIP_PING_SECONDS="0" \
    ELEVENLABS_SRTP_MODE="forbidden" \
    ELEVENLABS_SIP_TARGET="agent" \
    PBX_SIP_HOST="mock-pbx" \
    PBX_SIP_PORT="5060" \
    PBX_SIP_USERNAME="unused" \
    PBX_SIP_REGISTER="false" \
    PBX_SIP_TRANSPORT="udp" \
    PBX_SIP_PING_SECONDS="20" \
    PBX_SRTP_MODE="forbidden" \
    PBX_CALLER_ID_TYPE="pid" \
    CARRIER_SRTP_MODE="optional" \
    DEMO_DID_REGEX="^\\+?390212345678$" \
    AI_ANSWER_TIMEOUT_SECONDS="30" \
    PBX_ANSWER_TIMEOUT_SECONDS="20"

COPY conf/ /etc/freeswitch/
COPY docker-entrypoint.sh /voice-gateway-entrypoint.sh
COPY healthcheck.sh /voice-gateway-healthcheck.sh

RUN chmod 0755 /voice-gateway-entrypoint.sh /voice-gateway-healthcheck.sh \
    && mkdir -p /var/lib/freeswitch/db /var/lib/freeswitch/storage /var/log/freeswitch /var/run/freeswitch

EXPOSE 5060/udp 5060/tcp 5061/tcp 8021/tcp 16384-16484/udp

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD ["/voice-gateway-healthcheck.sh"]

ENTRYPOINT ["/voice-gateway-entrypoint.sh"]

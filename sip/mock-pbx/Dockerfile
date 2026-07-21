FROM safarov/freeswitch:1.10.12

LABEL org.opencontainers.image.title="AI Voice Gateway mock PBX"
LABEL org.opencontainers.image.description="Development-only deterministic SIP PBX simulator"

ENV SOUND_RATES="" \
    SOUND_TYPES="" \
    MOCK_PBX_SIP_PORT="5060" \
    MOCK_PBX_EXTERNAL_SIP_IP="auto" \
    MOCK_PBX_EXTERNAL_RTP_IP="auto" \
    MOCK_PBX_DELAY_MS="5000" \
    MOCK_PBX_NO_ANSWER_MS="30000"

COPY conf/ /etc/freeswitch/
COPY docker-entrypoint.sh /mock-pbx-entrypoint.sh
COPY healthcheck.sh /mock-pbx-healthcheck.sh

RUN chmod 0755 /mock-pbx-entrypoint.sh /mock-pbx-healthcheck.sh \
    && mkdir -p /var/lib/freeswitch/db /var/lib/freeswitch/storage /var/log/freeswitch /var/run/freeswitch

EXPOSE 5060/udp 5060/tcp 16485-16585/udp

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD ["/mock-pbx-healthcheck.sh"]

ENTRYPOINT ["/mock-pbx-entrypoint.sh"]

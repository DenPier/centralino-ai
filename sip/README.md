# SIP and media plane

This directory contains two real FreeSWITCH configurations:

- `freeswitch/` is the PBX-independent B2BUA/media gateway;
- `mock-pbx/` is a development-only PBX simulator with deterministic outcomes.

FreeSWITCH was selected instead of implementing SIP in Node.js because it
already terminates SIP dialogs and RTP, handles independent call legs,
negotiates codecs/SRTP, generates ringback, processes REFER, and exposes an
Event Socket control plane. Application authorization and routing remain in
the TypeScript control plane; FreeSWITCH remains in the signaling/media plane.

## Network contract

| Service              |  Container port | Suggested host mapping | Purpose                      |
| -------------------- | --------------: | ---------------------: | ---------------------------- |
| Gateway SIP UDP/TCP  |            5060 |                   5060 | carrier and trunk signaling  |
| Gateway SIP TLS      |            5061 |                   5061 | optional TLS signaling       |
| Gateway ESL          |        8021/TCP |                   none | private worker control plane |
| Gateway RTP          | 16384-16484/UDP |             same range | relayed media                |
| Mock PBX SIP UDP/TCP |            5060 |                   5070 | local PBX tests              |
| Mock PBX RTP         | 16485-16585/UDP |             same range | local PBX media              |

Do not publish ESL port 8021. In production, narrow the private-range ACLs in
`freeswitch/conf/autoload_configs/acl.conf.xml` to the worker network and the
actual carrier/ElevenLabs/PBX CIDRs. The mock PBX is intentionally unauthenticated
inside the local network and must never be deployed on an Internet-facing host.

## Inbound call flow

The `external` Sofia profile accepts only provisioned DIDs. The included demo
route is `+390212345678` (or without `+`) and maps to `azienda-demo`. It rejects
unknown Request-URIs, invalid caller identities and direct calls to `handoff`.

For a valid call, FreeSWITCH generates its own call and correlation IDs and
adds these headers to the separate ElevenLabs leg:

```text
X-CALL-ID: <gateway UUID>
X-CALLER-ID: <validated caller number>
X-TENANT-ID: azienda-demo
X-CORRELATION-ID: <gateway UUID>
```

The values do not select a technical destination. The only configured AI dial
string is `sofia/gateway/elevenlabs/$${elevenlabs_sip_target}`.

## Controlled handoff and ESL contract

ElevenLabs should send an in-dialog REFER with this fixed target and a route token:

```text
Refer-To: <sip:handoff@voice-gateway.local>
X-Route-Token: <opaque-token>
```

Before bridging to ElevenLabs, the gateway fixes the REFER context to the
otherwise unreachable `transfer_handler` context, marks only the validated
caller leg as eligible, and registers a Sofia watcher for `X-Route-Token`
before the AI leg enters `CS_INIT`. That context accepts only the literal user
`handoff` and an exact Refer-To host equal to `SIP_DOMAIN` (default
`voice-gateway.local`). FreeSWITCH 1.10.12 preserves the parsed header on the
transferred caller as `sip_refer_to`; the dialplan accepts only the exact bare
URI or the exact single token parameter form. It never concatenates the token,
Refer-To value, or any model-provided value into a dial string.

For a dedicated-header REFER, Sofia emits the
`sofia::notify_watched_header` custom event before transferring the caller. The event includes
the AI-leg UUID, caller-leg UUID, tenant/call correlation variables and raw
header value. The eligible caller is parked with
`handoff_token_source=watched_header`; the worker must atomically consume a
matching short-lived cache entry or reject it. The token must be exactly 43
URL-safe characters.

The worker connected through inbound ESL must:

1. subscribe to `CHANNEL_PARK`, hangup,
   `CUSTOM sofia::notify_watched_header` and Sofia transfer events;
2. for a watched header, require the ElevenLabs gateway name, outbound
   direction, REFER method, exact header name, valid token syntax and consistent
   AI/caller/call/tenant identifiers; peer IP/firewall policy remains a Sofia/SBC
   trust-boundary control rather than a worker event field; cache the token for
   only a few seconds and never log the event wholesale;
3. select only parks with `variable_handoff_requested=true`, then use either
   `variable_route_token` or atomically consume the matching watched-header
   cache entry;
4. read `variable_call_id`, `variable_tenant_id` and
   `variable_correlation_id` from the trusted event;
5. call the authenticated internal handoff validation API and atomically consume
   the token;
6. accept only a connector/destination returned by that API;
7. originate `sofia/gateway/pbx/<normalized-authorized-destination>` with a
   bounded timeout and the configured caller identity policy;
8. bridge the returned PBX UUID to the parked caller UUID;
9. kill both remaining legs on caller hangup, and execute backend-selected
   fallback routes for busy/no-answer/reject/unavailable outcomes.

The worker must never accept an arbitrary originate string over a public API.
It should map connector IDs to a fixed gateway name and extensions to a strict
tenant-specific pattern before issuing an ESL command.

### REFER interoperability boundary

The SIPp scenario proves the repository's intended REFER signaling shape, but
it does **not** certify ElevenLabs interoperability. A local packet-level test
with the pinned FreeSWITCH 1.10.12 image confirmed that Sofia accepts the REFER
but does not copy an unknown `X-Route-Token` header onto the transferred caller
channel. It also confirmed that the pre-initialized header watcher emits the
token and both leg identifiers as `sofia::notify_watched_header`; this is the
implemented header-only control-plane path.

As a separately testable compatibility fallback, the Docker lab sends the same
opaque token in both the dedicated header and one strictly constrained URI
parameter:

```text
Refer-To: <sip:handoff@voice-gateway.local;x-route-token=<opaque-token>>
X-Route-Token: <opaque-token>
```

FreeSWITCH 1.10.12 promotes that URI parameter to the transferred channel as
`sip_h_X-FS-Refer-Params`; the dialplan accepts only the exact single parameter
`x-route-token=<43 URL-safe characters>`. The SIP user and host remain fixed,
and neither the parameter nor the header can select a dial string.

Whether ElevenLabs can emit that URI parameter, and whether its edge or an
intervening SBC preserves either token carrier, must be verified with a packet
capture in a non-production environment before go-live.

If neither token carrier is supported, do not silently fall back to a
caller-selected number. Agree and threat-model another mechanism with the
provider, or terminate REFER on a purpose-built SIP edge proxy. That external
integration remains deliberately fail-closed.

## Mock PBX outcomes

The mock accepts both the raw extension and the sample `880` technical prefix.

| Destination | SIP behavior                        | Mapped gateway cause       |
| ----------: | ----------------------------------- | -------------------------- |
|         201 | rings, answers, echoes media        | success                    |
|         202 | `486 Busy Here`                     | `USER_BUSY`                |
|         203 | rings, never answers before timeout | `NO_ANSWER`                |
|         204 | `603 Decline`                       | `CALL_REJECTED`            |
|         205 | answers after `MOCK_PBX_DELAY_MS`   | success after delay        |
|         600 | simulated administration queue      | answers after 1 s          |
|         700 | simulated sales queue               | answers after 1 s          |
|         900 | general operator                    | answers immediately        |
|         999 | voicemail tone then echo            | answers immediately        |
|         503 | `503 Service Unavailable`           | `NORMAL_TEMPORARY_FAILURE` |

The real `880203 -> 203` transformation belongs in the tenant connector or a
3CX inbound rule. The mock accepts both formats so either connector strategy can
be tested without teaching the AI any extension.

## Configuration

The Dockerfiles contain safe non-secret defaults. Password-shaped defaults are
set only by the runtime entrypoint so they are not stored in image metadata.
Override all development placeholders through Compose `.env`; use Docker/Kubernetes
secrets or a production secret manager outside development.

Important variables are:

- `FREESWITCH_ESL_PASSWORD`;
- `SIP_DOMAIN`, `EXTERNAL_SIP_IP`, `EXTERNAL_RTP_IP`, `SIP_PORT`;
- `CARRIER_SIP_CIDR`, `ELEVENLABS_SIP_CIDR`, `DEMO_DID_REGEX`;
- `ELEVENLABS_SIP_HOST`, `ELEVENLABS_SIP_PORT`, username/password, register,
  transport, OPTIONS ping interval and target;
- `PBX_SIP_HOST`, `PBX_SIP_PORT`, username/password, register and transport;
- `PBX_CALLER_ID_TYPE=pid|rpid|none`;
- `CARRIER_SRTP_MODE`, `ELEVENLABS_SRTP_MODE`, `PBX_SRTP_MODE` with
  `default|forbidden|optional|mandatory`;
- `SIP_TLS_ENABLED`, `SIP_TLS_VERSION`, `SIP_TLS_VERIFY_POLICY`;
- `AI_ANSWER_TIMEOUT_SECONDS`, `PBX_ANSWER_TIMEOUT_SECONDS`.

Development defaults use UDP/RTP. TLS requires a certificate/key pair mounted
in FreeSWITCH's certificate directory and a real trust policy. Production
should normally use `SIP_TLS_VERIFY_POLICY=all` (or at least `out`) and
`mandatory` SRTP when both peers support it. Certificate names, mutual TLS and
the precise ElevenLabs/3CX cipher support require external systems and are not
claimed as locally validated.

Caller ID is generated from the validated carrier leg. `pid` emits
P-Asserted-Identity; `rpid` selects Remote-Party-ID. A real PBX must trust these
headers only on its authenticated/IP-allowlisted gateway trunk.

## Standalone validation

From the repository root:

```bash
./sip/scripts/validate-config.sh
```

The script builds both images, boots them on an isolated network, verifies Sofia
profiles/codecs, then asserts answer, 486, timeout, reject and 503 mappings. It
does not need ElevenLabs or 3CX credentials.

For manual builds:

```bash
docker build -t centralino/freeswitch ./sip/freeswitch
docker build -t centralino/mock-pbx ./sip/mock-pbx
```

With the main Compose stack, use `sip/scripts/fs-cli.sh status`; set
`FREESWITCH_CONTAINER` if the Compose container name differs.

## SIPp scenarios

See `tests/sipp/README.md`. The scenarios cover incoming call, controlled REFER,
200 answer, 486 busy, ringing timeout/CANCEL, and caller hangup. SIPp is a
signaling harness; validate RTP/NAT separately with `sngrep`, a test handset and
two-way audio. Never enable `sip-trace` in production because raw traces may
contain route tokens and caller data.

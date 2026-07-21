# SIPp scenarios

These scenarios validate SIP signaling contracts without a real carrier,
ElevenLabs account or enterprise PBX.

Install SIPp on Debian/Ubuntu with `apt install sip-tester`, or build the local
tool image:

```bash
docker build -t centralino/sipp ./tests/sipp
```

The helper uses a host `sipp` binary by default:

```bash
SIP_HOST=127.0.0.1 SIP_PORT=5060 DID=390212345678 \
  ./tests/sipp/run-scenario.sh incoming

SIP_HOST=127.0.0.1 SIP_PORT=5060 DID=390212345678 \
  ./tests/sipp/run-scenario.sh hangup
```

To run the complete isolated carrier -> gateway -> AI REFER signaling lab with
Docker (including the assertion that the caller reaches `park`):

```bash
./tests/sipp/run-local-refer-lab.sh

REFER_TOKEN_CARRIER=header ./tests/sipp/run-local-refer-lab.sh

EXPECTED_HANDOFF=rejected REFER_HOST=unauthorized.invalid \
  REFER_TOKEN_CARRIER=header ./tests/sipp/run-local-refer-lab.sh

GATEWAY_SIP_DOMAIN=handoff.example REFER_TOKEN_CARRIER=header \
  ./tests/sipp/run-local-refer-lab.sh
```

The first command tests the dual/URI compatibility path; the second tests the
dedicated watched-header path. Both assert the narrow ESL watcher event without
printing its raw token. The third proves that a different Refer-To host is
rejected before `park`; the fourth proves a configured domain is accepted. This local lab does not consume the token through the backend or dial the PBX;
those control-plane behaviors are covered separately by worker/API tests.

When Compose publishes the mock PBX as `5070:5060`, run UAC scenarios against
port 5070. The three UAS scenarios instead listen for calls originated by a
gateway/softphone:

```bash
SIP_LISTEN_IP=0.0.0.0 SIP_LISTEN_PORT=5090 \
  ./tests/sipp/run-scenario.sh 200-uas

SIP_LISTEN_IP=0.0.0.0 SIP_LISTEN_PORT=5090 \
  ./tests/sipp/run-scenario.sh 486-uas

SIP_LISTEN_IP=0.0.0.0 SIP_LISTEN_PORT=5090 \
  ./tests/sipp/run-scenario.sh timeout-uas
```

For the REFER flow, point the gateway's ElevenLabs trunk to the SIPp listener
(`ELEVENLABS_SIP_HOST=<host-reachable-from-container>`, port 5090, target
`agent`). Start the UAS with a fresh token returned by the routing API, then
place the inbound call in a second terminal:

```bash
ROUTE_TOKEN='<fresh opaque token>' SIP_LISTEN_PORT=5090 \
  ./tests/sipp/run-scenario.sh refer-uas

SIP_HOST=127.0.0.1 SIP_PORT=5060 DID=390212345678 \
  ./tests/sipp/run-scenario.sh incoming
```

`refer-uas` uses the dedicated header only by default. To exercise the pinned
FreeSWITCH URI-parameter compatibility path instead, set
`REFER_TOKEN_CARRIER=dual`. `REFER_HOST` defaults to the gateway's
`voice-gateway.local` domain and is useful for explicit negative tests.

The default REFER scenario sends:

```text
Refer-To: <sip:handoff@voice-gateway.local>
X-Route-Token: <token>
```

The gateway pre-registers a Sofia watcher for that header. In the pinned
FreeSWITCH 1.10.12 local lab, the watcher emits a narrowly subscribed ESL event
with the token and both leg identifiers; the raw header is not copied to the
transferred caller channel. With `REFER_TOKEN_CARRIER=dual`, the scenario also
puts the same token in the strict URI parameter `;x-route-token=<token>`, which
that version exposes directly on the caller channel. The target user and host
remain fixed in both modes.

The scenario expects `202 Accepted`, a REFER NOTIFY, and teardown of the AI leg.
A syntactically valid dummy token is the runner default, but the backend must
reject it; use a real one-time token for an end-to-end success test. Provider
support for either token carrier is not asserted and requires an external lab.

The scenarios are:

- `incoming.xml`: carrier-like UAC, 200/ACK, 15-second call, BYE;
- `elevenlabs-refer-uas.xml`: AI-like UAS that answers then sends REFER;
- `uas-200.xml`: endpoint answer and normal remote BYE;
- `uas-busy-486.xml`: deterministic busy response;
- `uas-timeout.xml`: ringing until CANCEL, then 487;
- `caller-hangup.xml`: caller CANCEL while ringing.

Use `-trace_msg -message_file <path>` only in an isolated development lab.
Those files contain the full route token and caller identity. Packet-level
interoperability with ElevenLabs and a real PBX remains an external validation
step; the local scenarios cannot prove that an intervening SBC preserves a
custom REFER header.

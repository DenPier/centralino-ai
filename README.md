# AI Voice Gateway

Gateway SIP/B2BUA multi-tenant che mantiene ElevenLabs indipendente dal centralino aziendale. FreeSWITCH termina signaling e RTP; il control plane TypeScript risolve la directory, emette autorizzazioni monouso e governa il trasferimento verso un connector PBX. ElevenLabs non riceve mai interni, SIP URI, host o credenziali.

## Architettura

È stato scelto **FreeSWITCH** perché è un B2BUA/media server maturo, gestisce SIP/RTP/NAT/codec/REFER e offre Event Socket per un controllo esterno. Node.js non implementa uno stack SIP: API e worker formano esclusivamente il control plane.

```mermaid
flowchart LR
    C[Carrier / numero pubblico] -->|INVITE + RTP| FS[FreeSWITCH B2BUA]
    FS -->|gamba SIP separata| EL[ElevenLabs Agent]
    EL -->|directory tool: nomi soltanto| API[Fastify API]
    API --> PG[(PostgreSQL)]
    API --> R[(Redis: token TTL monouso)]
    EL -->|REFER fisso: handoff + token controllato| FS
    FS -->|CHANNEL_PARK / ESL| W[Media worker]
    W -->|consume token + route tecnica| API
    W -->|originate / bridge| FS
    FS -->|SIP trunk| PBX[PBX connector]
    PBX --> EXT[Interno / coda / gruppo]
```

Il numero pubblico termina sul gateway, non su 3CX. Il connector iniziale 3CX usa un trunk SIP standard e lo stesso nucleo supporta un PBX SIP generico. I connector Asterisk, FreePBX, DID pubblico e API proprietarie sono placeholder espliciti che falliscono chiusi: non fingono di effettuare chiamate.

## Avvio locale

Prerequisiti: Docker con Compose v2/v5, oppure Node.js 20+ per eseguire i test senza container.

```bash
cp .env.example .env
docker compose up --build
```

Servizi principali:

| Servizio   | Endpoint host           | Scopo                                               |
| ---------- | ----------------------- | --------------------------------------------------- |
| API        | `http://localhost:3000` | routing, internal/admin API, metriche               |
| Worker     | `http://localhost:3001` | ESL, originate, bridge, fallback                    |
| FreeSWITCH | SIP `5060`, TLS `5061`  | gateway B2BUA; RTP `16384-16484/udp`                |
| Mock PBX   | SIP `5070`              | destinazioni deterministiche; RTP `16485-16585/udp` |
| PostgreSQL | `5432`                  | directory, configurazione, chiamate ed eventi       |
| Redis      | `6379`                  | token e nonce anti-replay                           |

Compose applica le migration e il seed prima di avviare l’API. Il trunk ElevenLabs locale punta intenzionalmente al mock PBX: consente test senza cloud, ma non simula l’intelligenza o le API ElevenLabs.

```bash
make health                    # liveness/readiness API, worker, media server
make mvp                       # resolve → consume → replay rejection
make e2e                       # ESL → mock PBX 201 → bridge completo
REFER_TOKEN_CARRIER=header ./tests/sipp/run-local-refer-lab.sh
REFER_TOKEN_CARRIER=dual ./tests/sipp/run-local-refer-lab.sh
docker compose --profile observability up --build
```

Prometheus e Grafana sono opzionali (`9090` e `3002`). Tutte le credenziali presenti nei default sono segnaposto di sviluppo.

## Verifica rapida delle API

Il seed contiene `azienda-demo`, la chiamata `call-123`, Mario Rossi e correlation ID `60000000-0000-4000-8000-000000000001`.

```bash
curl --fail-with-body http://localhost:3000/api/v1/routing/resolve-destination \
  -H 'Authorization: Bearer dev-only-routing-api-key-change-me' \
  -H 'Content-Type: application/json' \
  -d '{
    "tenant_id":"azienda-demo",
    "call_id":"call-123",
    "requested_person":"ufficio fatture",
    "caller_id":"+393331234567"
  }'
```

La risposta pubblica contiene soltanto `display_name`, token opaco e TTL. Dopo aver copiato il token:

```bash
curl --fail-with-body http://localhost:3000/api/v1/internal/handoff/validate \
  -H 'Authorization: Bearer dev-only-internal-service-token-change-me' \
  -H 'x-tenant-id: azienda-demo' \
  -H 'Content-Type: application/json' \
  -d '{
    "route_token":"TOKEN_OPACO",
    "call_id":"call-123",
    "correlation_id":"60000000-0000-4000-8000-000000000001"
  }'
```

Solo questa API interna restituisce al worker il target tecnico `201`, connector e fallback. Ripetere la richiesta con lo stesso token produce `409 route_token_used`. `scripts/mvp-check.sh` automatizza il flusso usando una nuova sessione a ogni esecuzione.

Un evento SIP in ingresso viene registrato così (il worker lo fa automaticamente):

```bash
curl --fail-with-body http://localhost:3000/api/v1/internal/calls/events \
  -H 'Authorization: Bearer dev-only-internal-service-token-change-me' \
  -H 'Content-Type: application/json' \
  -d '{
    "call_id":"call-example-1",
    "correlation_id":"24b8f1f1-479a-4c42-94fa-7d5b134ea3a2",
    "caller_id":"+393331234567",
    "called_number":"+390212345678",
    "source_trunk":"carrier_demo",
    "event_type":"incoming",
    "source":"freeswitch",
    "idempotency_key":"24b8f1f1-479a-4c42-94fa-7d5b134ea3a2:incoming",
    "payload":{}
  }'
```

Il tenant viene ricavato da DID e trunk quando `tenant_id` non è presente. Le API admin richiedono `x-api-key`; le risorse tenant-scoped richiedono anche `x-tenant-id`. Vedere [docs/api.md](docs/api.md).

Il demo usa un solo `ROUTING_API_KEY`. In produzione `ROUTING_API_KEYS_JSON` è obbligatorio: ogni agente/workspace ElevenLabs riceve esclusivamente il Bearer del proprio tenant e la chiave globale viene disabilitata.

## Chiamata completa

1. Il carrier invia un INVITE per `+390212345678` a FreeSWITCH.
2. Il dialplan assegna tenant/call/correlation ID, conserva il Caller ID e apre una seconda gamba verso ElevenLabs con header `X-*` controllati.
3. L’agente chiama `resolve-destination`; matching Unicode/alias/fuzzy restituisce zero, una o più corrispondenze. L’ambiguità non viene risolta arbitrariamente.
4. Per una corrispondenza l’API salva in Redis solo il record autorizzativo indicizzato da SHA-256 e restituisce 32 byte casuali base64url. Un nuovo token per la stessa chiamata revoca il precedente.
5. ElevenLabs invia REFER solo a `sip:handoff@voice-gateway...`, includendo `X-Route-Token`. FreeSWITCH 1.10.12 non copia l’header sul caller channel, ma il watcher Sofia emette prima del transfer un evento ESL correlato alle due gambe.
6. Il worker verifica metodo/direzione, gateway ElevenLabs, UUID A/B, tenant, call/correlation e transfer context; conserva il token per 10 secondi e lo consuma una sola volta quando FreeSWITCH parcheggia l’A-leg con i marker autorizzati. Mismatch o scadenza terminano la chiamata senza originate PBX. Il parametro URI rigidamente validato resta un fallback locale separato.
7. Il connector normalizza la destinazione e genera esclusivamente un target del trunk allowlisted. Per il demo: `201 → 880201 → gateway pbx`.
8. Il mock 201 risponde; il worker registra `PBX_DIALING → PBX_RINGING → PBX_ANSWERED → BRIDGING → BRIDGED` e chiude la gamba AI.
9. Il 202 produce busy e passa alla coda 700; il 203 produce no-answer e passa all’operatore 900. Cicli e profondità eccessiva vengono bloccati.
10. L’hangup del chiamante cancella l’originate pendente e termina tutte le gambe.

Gli interni mock sono 201 risposta, 202 occupato, 203 no-answer, 204 rifiuto, 205 risposta ritardata, 600/700 code, 900 operatore e 999 voicemail.

## Test e qualità

```bash
npm ci
npm run lint
npm run typecheck
npm test                       # unit test; integration suite visibile come skipped
npm run test:integration       # avvia PostgreSQL/Redis, migra, seed e testa API reali
npm run build
docker compose build
REFER_TOKEN_CARRIER=header ./tests/sipp/run-local-refer-lab.sh
```

I test coprono matching e inattivi, macchina a stati, fallback/cicli, connector/Caller ID e target injection, token valido/scaduto/alterato/cross-tenant/replay/race, AES-GCM, HMAC e isolamento SQL/API. Gli scenari in `tests/sipp` coprono INVITE, REFER, 200, 486, timeout e hangup.

## Struttura principale

```text
apps/api/                 Fastify, repository SQL, token/HMAC, admin e metriche
apps/worker/              client ESL, eventi SIP, handoff, originate/bridge/fallback
packages/domain/          matching, state machine, fallback planner, entità
packages/pbx-connectors/  contratto, generic SIP, 3CX e placeholder espliciti
database/                 migration PostgreSQL e seed multi-tenant demo
sip/freeswitch/           B2BUA, profili/gateway e dialplan controllato
sip/mock-pbx/             simulatore SIP deterministico
tests/integration/        PostgreSQL + Redis + Fastify reale
tests/sipp/               scenari signaling
docs/                     architettura e runbook operativi
config/                   Prometheus e provisioning Grafana
scripts/                  bootstrap, health, MVP e test
```

Documentazione:

- [Architettura](docs/architecture.md) e [call flow](docs/call-flows.md)
- [Configurazione ElevenLabs](docs/elevenlabs-setup.md)
- [Trunk e routing 3CX](docs/3cx-setup.md)
- [API](docs/api.md), [sicurezza](docs/security.md) e [troubleshooting](docs/troubleshooting.md)
- [Deploy di produzione](docs/production-deployment.md)
- [Configurazione SIP locale](sip/README.md)

## Stato reale e limiti noti

Implementato e testabile localmente: dominio, schema/seed, directory, token Redis monouso, HMAC/service token, CRUD tenant-scoped, state machine, worker ESL, connector generic/3CX SIP, fallback, mock PBX, metriche, container e scenari SIPp.

Richiede un ambiente esterno:

- credenziali e trunk SIP ElevenLabs;
- carrier/DID pubblico, DNS e firewall/NAT;
- trunk 3CX reale e relative regole inbound;
- certificati pubblici SIP TLS, SRTP e mTLS;
- verifica sul tenant ElevenLabs che il custom header dinamico venga realmente emesso, integro e una sola volta nel dialogo REFER atteso. Il percorso header-only del gateway è testato localmente tramite `sofia::notify_watched_header`, senza dipendere dalla copia dell’header sul caller channel. Anche il parametro URI `x-route-token` è testato localmente come fallback, ma il relativo supporto lato ElevenLabs/SBC resta esterno. Un’alternativa è un webhook autenticato che consegna il token al control plane, mai un numero libero scelto dal modello.

Il lab usa TLS/SRTP disabilitati, ACL per reti private e segreti noti: non va esposto a Internet. Il worker oggi controlla un gateway FreeSWITCH staticamente provisionato per connector; provisioning dinamico e rotazione senza reload sono attività di produzione. Non sono implementati registrazione audio, trascrizione, billing, HA geografica né connector proprietari.

## Passi per la produzione

1. Separare reti carrier/control/data e applicare firewall/ACL per IP reali.
2. Usare SIP TLS + SRTP, mTLS per API interne e certificati con verifica peer.
3. Spostare segreti in Vault/KMS/secret manager, generare chiavi casuali e pianificare rotazione/dual-key.
4. Eseguire PostgreSQL e Redis in HA con backup, TLS, autenticazione e retention eventi definita.
5. Dimensionare CPS/canali/RTP e condurre test SIPp di carico, failover, NAT e audio bidirezionale.
6. Validare REFER/header su ElevenLabs e Request-URI/Caller ID sul PBX reale in staging.
7. Aggiungere synthetic calls, alert su errori/latency/concorrenza e dashboard operative.
8. Pin delle immagini per digest, SBOM, scansione dipendenze e rollout canary.

Le procedure dettagliate e i criteri di rollback sono in [docs/production-deployment.md](docs/production-deployment.md).

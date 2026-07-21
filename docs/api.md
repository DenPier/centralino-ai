# API HTTP

## Convenzioni

Base URL locale: `http://localhost:3000`. Tutti i payload, salvo `/metrics`, usano JSON UTF-8. Le rotte applicative sono versionate sotto `/api/v1`; health e metriche non lo sono.

Questa pagina descrive il contratto del progetto. Per una release distribuita, rotte, schemi e test nel codice hanno precedenza in caso di differenza; la release corrente non espone un endpoint OpenAPI. Le API di routing non rivelano destinazioni tecniche; soltanto l'API interna di handoff può farlo a un chiamante di servizio autenticato.

Header comuni:

| Header                           | Uso                                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------- |
| `content-type: application/json` | richiesto per body JSON                                                                           |
| `accept: application/json`       | consigliato                                                                                       |
| `x-request-id`                   | request ID HTTP opzionale usato dai log Fastify; non sostituisce il correlation ID della chiamata |
| `x-api-key`                      | autenticazione API amministrative                                                                 |
| `authorization: Bearer …`        | `ROUTING_API_KEY` sulle rotte directory o service token sulle rotte interne                       |
| `x-tenant-id`                    | UUID o slug tenant su handoff e risorse admin; non sostituisce i controlli sul token              |

Non inviare route token in URL, query string o log. I campi sconosciuti non fanno parte del contratto e il client non deve affidarsi alla loro conservazione; i valori oltre i limiti di schema vengono rifiutati.

## Errori

Gli errori applicativi usano un codice stabile e un messaggio solo quando utile. La validazione Zod ha questo formato:

```json
{
  "error": "validation_error",
  "details": [
    { "path": "requested_person", "message": "Too big: expected string to have <=120 characters" }
  ]
}
```

Gli altri errori sono normalmente `{ "error": "call_not_found" }` oppure `{ "error": "Error", "message": "..." }` per errori HTTP controllati. Non contengono stack, SQL, credenziali o token. Usare `x-request-id` e call correlation per trovare il dettaglio nei log.

| HTTP  | Significato                                                 |
| ----- | ----------------------------------------------------------- |
| `400` | JSON/sintassi non valida                                    |
| `401` | credenziale mancante o non valida                           |
| `403` | credenziale valida ma scope/tenant non autorizzato          |
| `404` | risorsa o call non trovata nello scope                      |
| `409` | conflitto, replay/idempotency o relazione già esistente     |
| `422` | richiesta semanticamente non valida/transizione impossibile |
| `429` | rate limit                                                  |
| `503` | dipendenza necessaria non pronta                            |

Per evitare oracle, le risposte dell'handoff possono accorpare token inesistente, alterato e scaduto in un errore generico; il motivo dettagliato resta in metriche/log sicuri.

## Health, readiness e metriche

### `GET /health`

Liveness del processo API. Non deve dipendere da sistemi remoti.

```json
{
  "status": "ok",
  "service": "api",
  "uptime_seconds": 42
}
```

Risponde `200` se l'event loop e il server HTTP sono vivi.

### `GET /ready`

Readiness operativa. Verifica PostgreSQL, Redis, raggiungibilità di FreeSWITCH/ESL e stato base dei connector configurati entro timeout limitati.

```json
{
  "status": "ready",
  "checks": {
    "postgres": true,
    "redis": true,
    "media_server": true,
    "connectors": { "total": 1, "active": 1, "degraded": 0 }
  }
}
```

Risponde `503` quando una dipendenza obbligatoria non è disponibile. I dettagli reali possono essere ridotti su un endpoint esposto pubblicamente.

Nella release corrente `media_server` deriva dall'health URL del worker e `connectors` è un riepilogo degli stati persistiti (`active/degraded`), non un SIP OPTIONS verso ogni PBX. La reachability end-to-end va monitorata con check sintetici separati.

### `GET /metrics`

Esposizione Prometheus (`text/plain; version=0.0.4`). In produzione deve essere raggiungibile solo dalla rete di osservabilità. Non include Caller ID, call ID, employee ID o token come label.

Metriche applicative registrate:

| Nome                                         | Label principali    | Significato                                    |
| -------------------------------------------- | ------------------- | ---------------------------------------------- |
| `voice_gateway_calls_total`                  | `tenant`, `outcome` | chiamate ricevute ed esiti terminali           |
| `voice_gateway_concurrent_calls`             | —                   | sessioni non terminali correnti                |
| `voice_gateway_call_duration_seconds`        | `outcome`           | durata fino all'evento terminale               |
| `voice_gateway_directory_resolution_seconds` | `status`            | latenza matching directory                     |
| `voice_gateway_transfers_total`              | `outcome`           | transfer bridged/falliti                       |
| `voice_gateway_pbx_failures_total`           | `reason`            | cause PBX normalizzate                         |
| `voice_gateway_route_token_validation_total` | `outcome`           | validazioni, mismatch e replay token           |
| `voice_gateway_elevenlabs_errors_total`      | —                   | eventi failed attribuiti alla gamba ElevenLabs |

Con `METRICS_ENABLED=true` sono incluse anche le metriche runtime `prom-client`. Gli handler aggiornano i contatori soltanto quando l'evento non è un duplicato idempotente.

## Routing per ElevenLabs

Le rotte di routing sono rate-limited e richiedono `Authorization: Bearer …`. Nel setup demo usano `ROUTING_API_KEY`; con `ROUTING_API_KEYS_JSON` ogni chiave è vincolata allo slug canonico `tenant_id` del body e la chiave globale non viene accettata. La mappa è obbligatoria con `NODE_ENV=production`. La sessione chiamata deve già esistere ed essere associata allo stesso tenant; le chiavi routing restano distinte da `ADMIN_API_KEY` e `INTERNAL_SERVICE_TOKEN`.

### `POST /api/v1/routing/resolve-destination`

Richiesta:

```json
{
  "tenant_id": "azienda-demo",
  "call_id": "call-123",
  "requested_person": "Mario Rossi",
  "requested_department": "amministrazione",
  "caller_id": "+393331234567"
}
```

Regole:

- `tenant_id` e `call_id` sono obbligatori;
- almeno uno tra persona e reparto è necessario;
- `caller_id` è contestuale e deve coincidere con la sessione quando presente; non autorizza nulla;
- stringhe vengono normalizzate ma conservano limiti stretti;
- inattivi, cross-tenant o privi di destinazione attiva non producono token.

Risposta risolta, `200`:

```json
{
  "status": "resolved",
  "display_name": "Mario Rossi",
  "route_token": "opaque-base64url-value",
  "expires_in_seconds": 60
}
```

Risposta ambigua, `200`:

```json
{
  "status": "ambiguous",
  "matches": [
    {
      "person_id": "40000000-0000-4000-8000-000000000001",
      "display_name": "Mario Rossi",
      "department": "Amministrazione"
    },
    {
      "person_id": "b858978f-5062-4a8e-b01d-8b5f6aa72f2f",
      "display_name": "Mario Rossi",
      "department": "Commerciale"
    }
  ]
}
```

Risposta non trovata, `200`:

```json
{
  "status": "not_found",
  "suggested_action": "ask_for_department_or_transfer_to_operator"
}
```

L'esito funzionale usa `200`: `not_found` non è un errore HTTP. Errori di tenant/call/auth/schema usano 4xx.

Esempio locale con i seed:

```bash
curl --fail-with-body http://localhost:3000/api/v1/routing/resolve-destination \
  -H 'content-type: application/json' \
  -H "authorization: Bearer ${ROUTING_API_KEY}" \
  --data '{
    "tenant_id":"azienda-demo",
    "call_id":"call-123",
    "requested_person":"Mario Rossi",
    "caller_id":"+393331234567"
  }'
```

### `POST /api/v1/routing/resolve-by-id`

Usata dopo un esito ambiguo. `person_id` è l'ID astratto restituito dalla precedente ricerca, non un interno.

```json
{
  "tenant_id": "azienda-demo",
  "call_id": "call-123",
  "person_id": "40000000-0000-4000-8000-000000000001",
  "caller_id": "+393331234567"
}
```

Risposta `resolved` identica a `resolve-destination`. Se ID, tenant, chiamata, dipendente o destinazione non sono validi, la risposta è `not_found` oppure un 4xx coerente, senza indicare l'esistenza della risorsa in un altro tenant.

## API interne

Queste rotte non devono essere pubblicate su Internet. Accettano, secondo `INTERNAL_AUTH_MODE`, Bearer service token, firma HMAC o entrambe le modalità. Vedere [security.md](security.md).

### `POST /api/v1/internal/handoff/validate`

Header:

```http
Authorization: Bearer <INTERNAL_SERVICE_TOKEN>
X-Tenant-Id: 00000000-0000-4000-8000-000000000001
Content-Type: application/json
```

Body:

```json
{
  "route_token": "opaque-base64url-value",
  "call_id": "call-123",
  "correlation_id": "60000000-0000-4000-8000-000000000001",
  "conversation_id": "optional-elevenlabs-id"
}
```

Su successo il token viene consumato prima della risposta. `routes` contiene la destinazione primaria seguita dalla catena fallback, già limitata e verificata:

```json
{
  "authorized": true,
  "call": {
    "id": "call-123",
    "correlation_id": "60000000-0000-4000-8000-000000000001",
    "caller_id": "+393331234567"
  },
  "routes": [
    {
      "destination_id": "30000000-0000-4000-8000-000000000201",
      "destination_type": "extension",
      "label": "Mario Rossi",
      "dial_string": "201",
      "timeout_seconds": 15,
      "failure_policy": {
        "busy": "fallback",
        "no_answer": "fallback",
        "rejected": "fallback",
        "unavailable": "fallback"
      },
      "connector": {
        "id": "10000000-0000-4000-8000-000000000001",
        "type": "generic_sip",
        "name": "Local mock PBX",
        "sip_host": "mock-pbx",
        "sip_port": 5060,
        "transport": "udp",
        "dial_prefix": "880",
        "strip_prefix": "",
        "codec_preferences": ["PCMA", "PCMU"],
        "tls_enabled": false,
        "srtp_enabled": false,
        "caller_id_policy": { "from": "original", "pai": true, "rpid": false },
        "gateway_name": "pbx"
      }
    }
  ]
}
```

Ogni route contiene una policy normalizzata con tutte le quattro cause. Il worker applica
`fallback` alla route successiva, `fail` come chiusura immediata e `voicemail` come salto alla
prossima route di tipo `voicemail` presente nella stessa lista autorizzata. Se non esiste, la
chiamata fallisce chiusa. Errori di rete PBX sono trattati come `unavailable`; autenticazione,
target invalido e cause ignote non attivano fallback impliciti. Alla fine della catena esplicita
l'API può aggiungere il default tenant, sempre verificando tenant, stato attivo, cicli e profondità.

Questa è l'unica risposta che contiene dial string e coordinate SIP e va trattata come dato sensibile interno. Password, chiavi e `encrypted_password` non vengono restituiti. Un secondo uso dello stesso token restituisce `409 route_token_used` anche dopo l'avanzamento dello stato chiamata. Un token ancora valido presentato mentre la call non è `DESTINATION_RESOLVED` restituisce invece `409 call_not_transferable` senza essere consumato; retry HTTP dopo timeout deve verificare l'esito tramite stato chiamata.

### `POST /api/v1/internal/calls/events`

Registra un evento normalizzato del media server/worker e applica la macchina a stati.

```json
{
  "idempotency_key": "event-b154e1e8-bcbe-475e-a70a-a6a8c6ccbe62",
  "tenant_id": "azienda-demo",
  "call_id": "call-123",
  "correlation_id": "60000000-0000-4000-8000-000000000001",
  "event_type": "pbx_ringing",
  "source": "freeswitch",
  "occurred_at": "2026-07-13T10:20:30.000Z",
  "payload": {
    "connector_id": "10000000-0000-4000-8000-000000000001",
    "sip_status": 180
  }
}
```

Eventi ammessi dal database:

```text
incoming, ai_dialing, ai_ringing, ai_connected, resolving, resolved,
transfer_requested, pbx_dialing, pbx_ringing, answered, bridging, bridged,
fallback_dialing, busy, no_answer, rejected, failed, caller_hangup,
destination_hangup, completed
```

`idempotency_key` (8–128 caratteri) rende sicuro un retry. Un duplicato restituisce un no-op; non ripete effetti. Una transizione impossibile restituisce `409` e genera un log di anomalia. Per `incoming`, il body deve includere anche `caller_id`, `called_number` e `source_trunk`; il tenant può essere risolto dal mapping called-number/trunk. Per gli eventi successivi `tenant_id` è necessario nella pratica per trovare la sessione.

Esempio risposta:

```json
{
  "accepted": true,
  "duplicate": false,
  "status": "PBX_RINGING"
}
```

Una nuova registrazione valida risponde `202`; un duplicato risponde `200`.

## API amministrative

Le API admin sono separate dal tool ElevenLabs e richiedono `x-api-key: <ADMIN_API_KEY>`. In produzione vanno poste dietro identity-aware proxy/RBAC; la chiave singola è il minimo tecnico del progetto, non un sistema IAM completo.

Superficie implementata:

| Risorsa      | Collection                              | Item                                            |
| ------------ | --------------------------------------- | ----------------------------------------------- |
| tenant       | `GET/POST /api/v1/admin/tenants`        | `PATCH/DELETE /api/v1/admin/tenants/:id`        |
| dipendenti   | `GET/POST /api/v1/admin/employees`      | `PATCH/DELETE /api/v1/admin/employees/:id`      |
| reparti      | `GET/POST /api/v1/admin/departments`    | `PATCH/DELETE /api/v1/admin/departments/:id`    |
| destinazioni | `GET/POST /api/v1/admin/destinations`   | `PATCH/DELETE /api/v1/admin/destinations/:id`   |
| fallback     | —                                       | `PATCH /api/v1/admin/destinations/:id/fallback` |
| connector    | `GET/POST /api/v1/admin/pbx-connectors` | `PATCH/DELETE /api/v1/admin/pbx-connectors/:id` |

Tutte le risorse eccetto la collection tenant richiedono `x-tenant-id` con slug o UUID. Le collection restituiscono `{ "items": [...] }`, ordinate per nome/label e senza paginazione nella release corrente. Le rotte GET item non sono implementate. Un ID di altro tenant restituisce `404`.

Il default tenant si configura o si rimuove con
`PATCH /api/v1/admin/tenants/:id` e
`{ "default_fallback_destination_id": "<uuid-o-null>" }`. La route valida appartenenza,
attivazione, cicli e profondità prima dell'aggiornamento.

### Esempio dipendente

```json
{
  "first_name": "Mario",
  "last_name": "Rossi",
  "display_name": "Mario Rossi",
  "email": "mario.rossi@example.test",
  "role": "Contabilita",
  "department_id": "20000000-0000-4000-8000-000000000001",
  "active": true,
  "aliases": ["Mario", "Rossi", "ufficio fatture"],
  "destination_id": "30000000-0000-4000-8000-000000000201"
}
```

### Esempio destinazione

```json
{
  "type": "extension",
  "label": "Mario Rossi",
  "pbx_connector_id": "10000000-0000-4000-8000-000000000001",
  "internal_extension": "201",
  "dial_string": "201",
  "timeout_seconds": 15,
  "fallback_destination_id": "30000000-0000-4000-8000-000000000600",
  "active": true,
  "failure_policy": {
    "busy": "fallback",
    "no_answer": "fallback",
    "rejected": "fallback",
    "unavailable": "fallback"
  }
}
```

Creazione/aggiornamento valida formato e connector nello stesso tenant. `failure_policy` accetta
solo le cause `busy`, `no_answer`, `rejected`, `unavailable` e le azioni `fallback`, `fail`,
`voicemail`; le cause omesse assumono `fallback`, mentre chiavi sconosciute sono respinte. Per
cambiare in modo esplicito il fallback usare preferibilmente
`PATCH /api/v1/admin/destinations/:id/fallback` con
`{ "fallback_destination_id": "<uuid-o-null>" }`: questa rotta controlla ciclo e profondità entro
`MAX_FALLBACK_ATTEMPTS`.

### Esempio connector 3CX

```json
{
  "type": "3cx",
  "name": "3CX Milano",
  "status": "active",
  "sip_host": "pbx.internal.example",
  "sip_port": 5061,
  "transport": "tls",
  "authentication_mode": "digest",
  "username": "voice-gateway",
  "password": "write-only-secret",
  "caller_id_policy": { "from": "original", "pai": true, "rpid": false },
  "dial_prefix": "880",
  "strip_prefix": "",
  "timeout_seconds": 25,
  "codec_preferences": ["PCMA", "PCMU"],
  "tls_enabled": true,
  "srtp_enabled": true
}
```

Nelle risposte `password` ed `encrypted_password` non compaiono. Un valore password omesso in PATCH mantiene il segreto; un valore esplicito valido (almeno 12 caratteri secondo lo schema) lo ruota. Non è attualmente restituito un flag `has_credentials`: l'assenza della password nella risposta non indica che il connector ne sia privo.

La validazione MVP richiede `tls_enabled=true` quando `transport=tls`, richiede TLS quando `srtp_enabled=true` e richiede una password presente/conservata per `authentication_mode=digest`.

`DELETE` di tenant, employee, destination e connector è un soft-delete (`disabled`/`active=false`); il reparto viene invece eliminato fisicamente e può fallire se referenziato. Verificare l'impatto prima dell'operazione.

## Autenticazione HMAC interna

Quando `INTERNAL_AUTH_MODE=hmac` o `either`, il client invia almeno:

```http
X-Timestamp: 1783938030
X-Nonce: 9f5f49b1-46db-4c21-8f72-bd971b41f1a5
X-Signature: <hmac-sha256>
```

La firma copre metodo, path, timestamp, nonce e digest della rappresentazione JSON stabile; la verifica usa confronto constant-time, tolleranza `HMAC_MAX_SKEW_SECONDS` e memorizzazione atomica del nonce per impedire replay. Il worker include il signer; altri client devono riusare la canonicalizzazione condivisa della release.

## Idempotenza e concorrenza

- Gli eventi usano `idempotency_key` univoco per call.
- L'emissione di token è legata alla destinazione risolta; chiamate ripetute del tool possono produrre token distinti, ma soltanto quello presentato e consumato autorizza l'handoff. Il worker deve accettare un solo transfer attivo per call.
- Il consumo Redis è atomico; due validate concorrenti producono al massimo un successo.
- PATCH admin dovrebbe usare `updated_at`/ETag o una precondizione in deployment con più amministratori.

## Limiti e validazione input

Valori raccomandati:

| Campo                | Limite/pattern                                                        |
| -------------------- | --------------------------------------------------------------------- |
| `route_token`        | Base64url esatto atteso dal servizio (32 byte casuali → 43 caratteri) |
| `tenant_id` routing  | slug o UUID, 2–64 caratteri; deve risolvere a un tenant attivo        |
| UUID                 | UUID valido                                                           |
| Caller/called number | E.164 normalizzato o formato trunk esplicitamente configurato         |
| nomi/reparti routing | 1–120 caratteri; normalizzazione applicativa e validazione schema     |
| SIP header derivato  | lunghezza stretta, CR/LF/NUL vietati                                  |
| `dial_string` admin  | pattern allowlist per connector, mai input del tool AI                |

## Dati demo

Il seed crea tenant `azienda-demo`, sessione `call-123`, Mario Rossi (`201`), Laura Bianchi (`202`), Luca Verdi (`203`), Anna Neri (`204`), code `600`/`700`, operatore `900` e voicemail `999`. Gli interni sono visibili qui perché questa è documentazione amministrativa; non devono comparire nelle risposte routing inviate al modello.

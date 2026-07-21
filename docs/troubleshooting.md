# Troubleshooting

## Metodo

Diagnostica sempre per singola chiamata, partendo da `call_id` e `correlation_id`, e separa i tre dialoghi SIP:

```text
carrier ↔ FreeSWITCH | FreeSWITCH ↔ ElevenLabs | FreeSWITCH ↔ PBX
```

Un `200 OK` su una gamba non prova le altre, e un Call-ID SIP non attraversa un B2BUA. Determina prima lo stato applicativo, poi signaling, infine RTP. Non abilitare debug globale in produzione senza una finestra e una retention controllate.

## Raccolta minima

Prima di cambiare configurazione annotare:

- timestamp UTC e timezone;
- tenant, DID, caller mascherato, `call_id`, `correlation_id`;
- stato e ultimo evento;
- node/release/config checksum;
- Call-ID SIP di ogni gamba;
- codice SIP/cause e direzione;
- codec/SDP e IP/porte RTP;
- se problema è riproducibile su mock, staging o solo esterno.

Non incollare in ticket token, Authorization, password, header Digest, transcript, audio o Caller ID completo.

## Triage rapido

```mermaid
flowchart TD
    A[Problema chiamata] --> B{GET /health}
    B -->|non 200| C[processo/API/container]
    B -->|200| D{GET /ready}
    D -->|503| E[DB, Redis, worker/media o connector]
    D -->|200| F{CallSession esiste?}
    F -->|no| G[carrier → gateway / tenant mapping / incoming event]
    F -->|sì| H{Ultimo stato}
    H -->|AI_*| I[gamba ElevenLabs]
    H -->|DESTINATION_*| J[tool/directory/call state]
    H -->|TRANSFER_REQUESTED| K[REFER, header, token, auth interna]
    H -->|PBX_*| L[connector/trunk/3CX]
    H -->|BRIDGED| M[RTP/audio/hangup]
    H -->|FAILED/CANCELLED| N[cause + cleanup/fallback]
```

## Comandi locali di base

Elencare i nomi effettivi dei servizi:

```bash
docker compose config --services
docker compose ps
docker compose logs --since=10m api worker freeswitch mock-pbx postgres redis
```

Se un nome non esiste, usare quello restituito dal primo comando.

Health:

```bash
curl -i http://localhost:3000/health
curl -i http://localhost:3000/ready
curl -i http://localhost:3000/metrics
curl -i http://localhost:3001/health
curl -i http://localhost:3001/ready
curl -i http://localhost:3001/metrics
```

Dipendenze:

```bash
docker compose exec postgres pg_isready
docker compose exec redis redis-cli ping
docker compose exec freeswitch fs_cli -x 'status'
docker compose exec freeswitch fs_cli -x 'sofia status'
docker compose exec freeswitch fs_cli -x 'show channels'
```

Non usare `redis-cli KEYS *` in produzione. Per PostgreSQL usare un account read-only e query per call/tenant, non dump completi.

## `GET /health` fallisce

1. `docker compose ps` e exit code;
2. log di startup, validazione env e bind porta;
3. conflitto su host `3000`/`3001`;
4. OOM/restart loop e disk pieno;
5. versione Node/immagine e migration/import mancanti.

`/health` non deve aspettare DB/Redis. Se è lento, il processo/event loop è saturo o il reverse proxy è il problema.

## `/ready` restituisce `503`

La risposta contiene check per PostgreSQL, Redis, media server/worker e connector.

### PostgreSQL false

- verificare `DATABASE_URL`, DNS, porta, TLS e credenziali;
- controllare che migration `001_initial.sql` sia applicata;
- cercare pool esaurito, `too many connections`, lock e disk;
- verificare clock/certificato se TLS;
- non correggere concedendo superuser all'applicazione.

### Redis false

- verificare `REDIS_URL`, auth/TLS e DNS;
- `redis-cli ping` dalla rete del container, non solo dall'host;
- controllare memoria, eviction, failover e latenza;
- Redis indisponibile deve bloccare nuovi token/handoff: non bypassare il controllo.

### `media_server` false

L'API controlla l'health del worker/media tramite `WORKER_HEALTH_URL`. Verificare worker `:3001`, connessione ESL a FreeSWITCH `:8021`, password/ACL e rete Docker. Un `fs_cli status` locale non prova che il worker possa autenticarsi via ESL.

### connector active = 0

Verificare che il seed/config abbia almeno un `pbx_connector_configuration.status='active'`, tenant attivo, host e port validi. Il summary DB non prova raggiungibilità SIP del PBX reale; usare OPTIONS/chiamata sintetica.

## Migration o seed falliscono

- database vuoto: applicare migration prima del seed;
- `pgcrypto`/`pg_trgm` non disponibili: installare estensioni con ruolo autorizzato, poi togliere privilegi elevati al runtime;
- errore foreign key: connector → destinazioni → fallback → employee nell'ordine previsto;
- seed ripetuto: deve essere idempotente sugli ID demo; non eseguirlo in produzione;
- collisione porte/volume vecchio: non cancellare volumi contenenti dati utente senza backup/approvazione.

Per controllare il demo:

```sql
SELECT id, slug, status FROM tenants WHERE slug='azienda-demo';
SELECT external_call_id, status, correlation_id
FROM call_sessions
WHERE external_call_id='call-123';
```

## `resolve-destination` dà 404/409

| Esito                 | Causa probabile                             | Controllo                                             |
| --------------------- | ------------------------------------------- | ----------------------------------------------------- |
| `tenant_not_found`    | slug/UUID errato, tenant non attivo         | tenant e header `X-TENANT-ID` ricevuto da ElevenLabs  |
| `call_not_found`      | evento `incoming` assente o call ID diverso | mapping `X-CALL-ID` → variabile provider; CallSession |
| `caller_id_mismatch`  | formato/caller diverso dal seed/sessione    | E.164, privacy, `+`, header riservato                 |
| `call_not_resolvable` | macchina a stati non consente nuova lookup  | ultimo evento/stato; non forzare update DB            |

Nel demo, `call-123` parte da stato `AI_CONNECTED`; dopo una risoluzione diventa `DESTINATION_RESOLVED`. Ripetere lo stesso curl senza creare/ripristinare una nuova sessione può essere correttamente rifiutato.

## Directory non trova un nome

Controllare:

1. tenant corretto;
2. employee e destination `active=true`;
3. relazione `employee_destinations` presente;
4. reparto/connector attivi;
5. alias e normalizzazione accenti/maiuscole;
6. `DIRECTORY_FUZZY_THRESHOLD` e ambiguity delta;
7. input reale del transcript, non ciò che si presume sia stato detto.

Non abbassare indiscriminatamente la soglia: aumenta trasferimenti errati. Aggiungere alias verificati e mantenere ambiguous quando la confidenza è simile.

## Tool ElevenLabs non chiama l'API

**Richiede ambiente esterno.** Verificare:

- URL HTTPS pubblico, DNS, catena certificato e metodo POST;
- auth connection invia esattamente il Bearer associato allo slug tenant in `ROUTING_API_KEYS_JSON` (oppure `ROUTING_API_KEY` solo nel demo) e non un secret admin/internal;
- timeout tool e risposta entro limite;
- schema parametri: campi LLM vs dynamic variable;
- prompt descrive chiaramente quando usare il tool;
- log access/API correlati senza token;
- piano/account supporta webhook tool durante chiamata telefonica.

Provare prima con `curl` da una rete esterna e un payload sintetico, poi dal tool preview, infine in chiamata SIP. Un successo dal browser non prova egress ElevenLabs.

## Variabili SIP mancanti o errate

Nella conversation history verificare:

```text
X-CALL-ID        → system__call_sid
X-CALLER-ID      → system__caller_id
X-TENANT-ID      → sip_tenant_id
X-CORRELATION-ID → sip_correlation_id
```

Se mancano:

- catturare INVITE gateway → ElevenLabs;
- assicurarsi che header inizi con `X-`, sia singolo e senza caratteri non validi;
- verificare che FreeSWITCH lo inserisca sulla gamba giusta;
- controllare rinomina/normalizzazione della release ElevenLabs;
- non impostare placeholder production che punta a `azienda-demo`.

## REFER non arriva

1. confermare che la conversazione usa SIP, non widget/chat;
2. transfer rule è `sip_refer`, non conference/blind;
3. user e host della destinazione SIP sono fissi; l'unico parametro eventualmente ammesso è `x-route-token`;
4. account/piano e trunk permettono REFER;
5. gateway FQDN è raggiungibile e tra i remote domain TLS;
6. Contact/Record-Route del dialog punta al gateway/SBC corretto;
7. firewall consente richieste in-dialog;
8. osservare con `sngrep`/PCAP su SBC e FreeSWITCH.

Non aprire una nuova porta o accettare REFER fuori dialog senza comprenderne l'impatto.

## REFER header-only: il token non compare sul caller channel

Questo è il comportamento atteso della build pinned FreeSWITCH 1.10.12: Sofia riceve `X-Route-Token`, ma non lo copia come `${sip_h_X-Route-Token}` sul caller channel creato dal blind transfer. Il percorso header-only non dipende da quella variabile. `sip_watch_headers=X-Route-Token` sulla gamba AI genera invece `CUSTOM sofia::notify_watched_header` **prima** del transfer; il worker correla l'evento e ne consuma la entry quando l'A-leg entra nel park idoneo.

Diagnosi, senza stampare il token:

1. verificare assignment `route_token → secret__route_token` e che l'esito corrente sia `resolved`;
2. catturare il REFER in un archivio protetto prima/dopo l'eventuale SBC: user/host devono essere fissi, il percorso primario non ha parametri URI e deve esserci un solo `X-Route-Token` di 43 caratteri `[A-Za-z0-9_-]`;
3. verificare che il bridge verso ElevenLabs sia stato creato con `sip_watch_headers=X-Route-Token` e che ESL sia sottoscritto a `CUSTOM sofia::notify_watched_header`;
4. controllare nei log sanitizzati se l'osservazione è stata accettata o il relativo `rejection_reason`: devono coincidere metodo REFER, direzione outbound, gateway ElevenLabs, watcher/transfer context e nome header;
5. verificare UUID validi e distinti per gamba AI/A-leg, `other-leg-unique-id`/originator coerenti e binding di call ID, correlation ID e tenant;
6. verificare che il caller park arrivi entro il TTL locale (10 secondi di default, configurato da `WATCHED_HEADER_TOKEN_TTL_MS`) con destinazione `handoff`, `allow_watched_handoff=true`, `handoff_requested=true`, `handoff_token_source=watched_header` e `transfer_source_uuid` uguale al source UUID;
7. ricordare che la cache è locale e consume-once: worker restart, evento mancante, conflitto, secondo park/replay, mismatch o scadenza fanno fallire l'handoff;
8. riprodurre il percorso sulla build pinned con `REFER_TOKEN_CARRIER=header ./tests/sipp/run-local-refer-lab.sh`.

Quando i controlli non coincidono, `watched REFER handoff rejected` seguito da `uuid_kill ... CALL_REJECTED` e nessun dial PBX è il comportamento fail-closed previsto. Non loggare l'evento custom completo: contiene il token in `Header-Value`.

Il parametro URI rimane un fallback separato, provabile localmente con `REFER_TOKEN_CARRIER=dual ./tests/sipp/run-local-refer-lab.sh`. In quel percorso `sip_h_X-FS-Refer-Params` deve corrispondere esattamente a `x-route-token=<43-char-token>`, senza `;`, altri parametri o encoding alternativo. Verificare separatamente se ElevenLabs interpola/preserva il parametro o se un SBC esegue una trasformazione strettamente vincolata.

Se il laboratorio header-only passa ma il flusso reale no, il gate principale è verificare che lo specifico account/piano/release ElevenLabs invii davvero il custom header dinamico, una sola volta e nel dialog corretto. Non usare nome pronunciato, Caller ID, user part variabile o interno come sostituto e non allargare il parser.

## Handoff risponde 401/409/410

| Risposta                           | Causa                                          | Azione                                                           |
| ---------------------------------- | ---------------------------------------------- | ---------------------------------------------------------------- |
| `401 route_token_*`                | token inesistente, alterato o auth errata      | distinguere auth da token nei log sicuri; verificare fingerprint |
| `409 call_binding_mismatch`        | call/correlation/tenant non coincidono         | non ritentare con valori inventati; correggere correlazione      |
| `409 route_token_used`             | replay o retry dopo successo                   | cercare prima validate con stesso fingerprint                    |
| `410 route_token_expired`          | conferma/REFER oltre TTL                       | ripetere lookup e conferma, non estendere senza misure           |
| `410 authorized_route_unavailable` | destinazione/connector cambiato dopo emissione | audit change config, nuova risoluzione                           |

Un token consumato resta consumato anche se il client non ha ricevuto la risposta HTTP. Il worker deve consultare stato/eventi e impedire doppio originate.

## Bearer interno rifiutato

- worker e API usano modalita compatibili (`service_token`, `hmac` o `either`)?
- header è esattamente `Authorization: Bearer <value>`?
- secret worker/API provengono dalla stessa versione nel secret manager?
- nessuno spazio/newline finale?
- proxy inoltra Authorization?

Non stampare il valore per confrontarlo. Confrontare version/hash del secret tramite processo controllato e ruotare se dubbio.

## HMAC rifiutato

Canonical:

```text
timestamp\nnonce\nMETHOD_UPPER\npath_with_query\nsha256_hex(stable_json_body)
```

Controllare in ordine:

1. timestamp Unix a 10 cifre e NTP entro `HMAC_MAX_SKEW_SECONDS`;
2. nonce Base64url-like 16–128 caratteri, unico;
3. metodo maiuscolo;
4. path include query esatta e stesso encoding/ordine;
5. body JSON serializzato stabilmente con chiavi ordinate, non raw pretty JSON;
6. firma hex lowercase HMAC-SHA256;
7. chiave corretta e nessun newline;
8. proxy non modifica path/query/body dopo la firma.

`replay_detected` significa nonce già usato nella finestra: generare un nuovo nonce e firma. Non aumentare lo skew per compensare clock non sincronizzati.

## FreeSWITCH non avvia

```bash
docker compose logs freeswitch
docker compose exec freeswitch fs_cli -x 'reloadxml'
docker compose exec freeswitch fs_cli -x 'sofia status profile external'
```

Cause tipiche:

- XML/template non renderizzato o variabile mancante;
- porta `5060/5061` o RTP già occupata;
- certificato/key non leggibile;
- modulo Sofia/ESL non caricato;
- advertised IP/DNS invalido;
- volume con file di una release incompatibile.

`reloadxml` che risponde OK non prova che un profilo abbia accettato tutte le modifiche; controllare log e riavvio profilo in una finestra sicura.

## Gateway SIP ElevenLabs non raggiungibile

```bash
docker compose exec freeswitch fs_cli -x 'sofia status gateway elevenlabs'
```

Verificare DNS A/AAAA/SRV/NAPTR, egress firewall, transport/porta, Digest realm, TLS SNI/SAN e URI con user part. In Docker Compose il gateway `elevenlabs` punta volutamente a `mock-pbx:5060`; non è una connessione esterna. In staging/produzione sostituire host, target, transport e credenziali con valori del secret store. Non fissare un singolo IP di un servizio distribuito salvo contratto enterprise specifico.

## PBX risponde 401/403/404/408/480/486/503

| Codice  | Diagnosi rapida                                                     |
| ------- | ------------------------------------------------------------------- |
| 401/407 | challenge normale se segue retry; altrimenti Auth ID/realm/password |
| 403     | Source Identification, IP/ACL, Caller ID policy, DID non ammesso    |
| 404     | Request-URI/CalledNum/DID/inbound rule errati                       |
| 408     | firewall, DNS, transport/porta o transazione senza risposta         |
| 480     | utente temporaneamente non disponibile/orari/registrazione          |
| 486     | busy previsto; deve attivare policy fallback                        |
| 503     | capacità, trunk/PBX down o maintenance                              |

Vedere [3cx-setup.md](3cx-setup.md) per header e mapping.

## Mock PBX

Contratto locale previsto:

| Destinazione      | Esito             |
| ----------------- | ----------------- |
| `201`             | answer/echo       |
| `202`             | `486 Busy Here`   |
| `203`             | ringing/no answer |
| `204`             | `603 Decline`     |
| `205`             | answer ritardata  |
| `600`             | coda simulata     |
| scenario dedicato | `503`             |

Il servizio ascolta come `mock-pbx:5060` nella rete Docker; il mapping host opzionale è `5070:5060` UDP/TCP. Il prefisso tecnico `880` può essere aggiunto/rimosso dal connector/dialplan secondo lo scenario. Se il comportamento differisce, controllare il dialplan del mock, non cambiare la logica applicativa per “far verde” il test.

## Audio monodirezionale

1. identifica quale direzione manca su quale gamba;
2. confronta SDP offer/answer `c=` e `m=audio`;
3. verifica RTP con contatori/PCAP su entrambe le interfacce;
4. advertised IP e NAT; nessun IP container in SDP esterno;
5. firewall sui range gateway `16384-16484` e peer;
6. disabilita SIP ALG;
7. prova PCMA soltanto in staging;
8. se SRTP, controlla `a=crypto`, suite e chiavi offer/answer;
9. controlla transcoding CPU e packet loss/jitter;
10. verifica che FreeSWITCH resti media anchor dopo REFER.

Una cattura con RTP in ingresso ma non in uscita punta a media policy/bridge/transcoding; nessun RTP in ingresso punta al peer/NAT/firewall.

## Nessun ringback o early media errato

- `180 Ringing` senza SDP: gateway genera ringback locale secondo policy;
- `183 Session Progress` con SDP: early media può sostituire ringback;
- non trattare 183 come answer;
- verificare `ignore_early_media`/ringback variables nel dialplan e codec compatibile;
- durante fallback evitare doppio ringback/MOH;
- testare carrier che richiede 183 e carrier che usa 180.

## DTMF non funziona

- SDP contiene `telephone-event` con payload coerente;
- FreeSWITCH/3CX impostati RFC2833/RFC4733;
- nessun lato forza SIP INFO o in-band;
- transcoding mantiene eventi;
- testare cifre e `*#` con IVR/coda;
- controllare durata/interdigit timing.

## TLS fallisce

- FQDN usato coincide con SAN;
- catena completa e CA trusted;
- certificato non scaduto/not-yet-valid e clock corretto;
- TLS 1.2+ e cipher comune;
- SNI e ruolo client/server corretti;
- porta/transport coerenti nell'URI;
- remote domain ElevenLabs configurato per REFER/BYE;
- limiti TLS trunk 3CX verificati con la versione target.

Non usare `verify=false` in produzione. Per isolare, provare TCP solo in staging e ripristinare TLS dopo la correzione.

## SRTP/codec: `488 Not Acceptable Here`

- almeno un codec comune PCMA/PCMU;
- ordine e payload coerenti;
- policy SRTP `required` su un lato e `disabled` sull'altro;
- suite crypto/keying supportati;
- SDP troppo grande/frammentato su UDP;
- G.722 offerto con clock rate/formato inatteso.

Ridurre temporaneamente a PCMA + RTP in una rete staging isolata, poi reintrodurre PCMU, G.722 e SRTP uno alla volta.

## Fallback non parte o va in loop

Verificare:

- `failure_policy` per busy/no_answer/rejected/unavailable;
- `fallback_destination_id` attivo e stesso tenant;
- connector attivo e dial target valido;
- `MAX_FALLBACK_ATTEMPTS`;
- causa SIP mappata correttamente;
- tentativo precedente chiuso prima del successivo;
- nessuna route 3CX che torna al gateway.

Il database contiene foreign key cross-tenant, ma la prevenzione ciclo richiede validazione della catena. Non correggere manualmente riferimenti in produzione senza transazione/audit.

## Stato chiamata bloccato

Confrontare ultimo `CallEvent`, canali FreeSWITCH e dialog SIP. Possibili cause:

- evento ESL perso/disconnessione;
- duplicate/idempotency key errata;
- transizione impossibile rifiutata;
- race answer/CANCEL;
- worker riavviato senza riconciliazione;
- timeout non programmato o timer perso.

Non fare `UPDATE call_sessions SET status=...` come rimedio. Chiudere le gambe con un runbook controllato, registrare evento correttivo/audit e correggere riconciliazione/idempotenza.

## Chiamante riaggancia ma restano gambe

- cercare `caller_hangup` e stato `CANCELLED/COMPLETED`;
- `show channels` e `uuid_dump <uuid>`;
- CANCEL verso INVITE pendente o BYE verso dialog answered;
- risposta 200 tardiva deve ricevere ACK/BYE;
- worker ha ricevuto ESL hangup complete?
- timer/fallback sono cancellati?

Un job reaper può rilevare orfani, ma non sostituisce cleanup event-driven. Deve verificare ownership/node/call prima di hangup.

## Rate limit `429`

- distinguere traffico legittimo concorrente da retry storm/abuso;
- `TRUST_PROXY` solo se reverse proxy noto, altrimenti IP spoofing;
- limitare per credenziale/tenant oltre che IP condivisi ElevenLabs;
- usare backoff jitter e nessun retry infinito;
- dimensionare sul picco chiamate e tool calls per chiamata;
- non alzare il limite senza capacity/security review.

## Catture e strumenti

### `sngrep`

Utile per call flow e header, non prova RTP audio. Filtrare per Call-ID/IP e mascherare dati prima di condividere.

### `tcpdump`/Wireshark

Solo sviluppo/staging o change approvato:

```bash
sudo tcpdump -i any -s 0 -w /secure/path/call.pcap 'port 5060 or port 5061 or portrange 16384-16585'
```

PCAP può contenere audio, Caller ID, token e credenziali Digest. Permessi `0600`, storage cifrato, durata minima, accesso auditato e cancellazione secondo retention. Con TLS/SRTP non disabilitare cifratura soltanto per una cattura production.

### SIPp

Scenari:

```text
tests/sipp/incoming.xml
tests/sipp/elevenlabs-refer-uas.xml
tests/sipp/uas-200.xml
tests/sipp/uas-busy-486.xml
tests/sipp/uas-timeout.xml
tests/sipp/caller-hangup.xml
```

Il runner cerca `sipp` (su Debian il pacchetto può chiamarsi `sip-tester`); è disponibile anche `tests/sipp/Dockerfile`.

```bash
SIP_HOST=127.0.0.1 SIP_PORT=5060 DID=+390212345678 \
  tests/sipp/run-scenario.sh incoming

SIP_HOST=127.0.0.1 SIP_PORT=5060 \
  tests/sipp/run-scenario.sh hangup

SIP_LISTEN_IP=0.0.0.0 SIP_LISTEN_PORT=5090 \
  tests/sipp/run-scenario.sh 200-uas
```

Sostituire `200-uas` con `486-uas` o `timeout-uas`. Per emulare ElevenLabs, avviare in un terminale:

```bash
ROUTE_TOKEN='<token-reale-emesso-per-la-call-di-test>' \
  tests/sipp/run-scenario.sh refer-uas
```

e nell'altro lo scenario `incoming`. Il token non deve finire nella history shell o nei log condivisi; preferire una variabile in una shell temporanea. Per il mock pubblicato sull'host usare `SIP_PORT=5070`. Eseguire gli scenari solo contro il profilo locale/staging autorizzato e con limiti CPS.

## Quando coinvolgere il provider

Aprire escalation ElevenLabs/3CX/carrier con:

- account/region/versione e timestamp UTC;
- Call-ID SIP della sola gamba interessata;
- trace sanitizzata che mostra richiesta/risposta e Contact/route set;
- risultato atteso/osservato e riproduzione minima;
- conferma di DNS, TLS, codec e source IP;
- nessun secret/token/audio non richiesto.

Un problema riprodotto solo col mock è interno; un contratto locale verde ma REFER/header assente su ElevenLabs è esterno/interoperabilità; audio perso tra gateway e 3CX richiede trace su entrambi i confini.

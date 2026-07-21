# Deployment in produzione

## Principio

`docker compose up --build` è il percorso di sviluppo e test locale. Non è una topologia production-grade né HA. La produzione richiede immagini immutabili, database gestiti/HA, rete segmentata, secret manager, SBC/load balancer SIP consapevole dei dialog, monitoraggio e collaudo con carrier, ElevenLabs e PBX reali.

## Topologia di riferimento

```mermaid
flowchart LR
    PSTN[PSTN / Carrier] --> SBC[SBC / SIP firewall<br/>VIP e ACL]
    SBC --> FS1[FreeSWITCH A]
    SBC --> FS2[FreeSWITCH B]
    FS1 --> EL[ElevenLabs]
    FS2 --> EL
    FS1 --> PBX[PBX / 3CX via VPN]
    FS2 --> PBX
    W1[Worker A] <--> FS1
    W2[Worker B] <--> FS2
    EL --> WAF[WAF / API gateway]
    WAF --> API1[API A]
    WAF --> API2[API B]
    API1 --> PG[(PostgreSQL HA)]
    API2 --> PG
    API1 --> R[(Redis HA)]
    API2 --> R
    W1 --> API1
    W2 --> API2
    OBS[Prometheus / logs / alerting] --> API1
    OBS --> W1
    OBS --> FS1
```

Ogni dialog SIP e flusso RTP resta sul media node che lo ha creato. L'SBC deve mantenere route/dialog affinity; non distribuire in modo casuale BYE, REFER o re-INVITE. Un guasto del media node interrompe normalmente le chiamate ancorate a quel nodo: l'HA riduce l'impatto sulle nuove chiamate, non migra magicamente RTP/dialog attivi.

## Ambienti

Usare account, reti, database, Redis, FQDN, certificati, DID e credenziali separati:

```text
development → mock e dati sintetici
staging     → trunk/DID reali dedicati, nessun traffico cliente
production  → traffico reale e change control
```

Non copiare dump produzione in sviluppo. Se serve un dataset realistico, sintetizzarlo o anonimizzarlo irreversibilmente.

## Prerequisiti

- regione e data residency approvate;
- account/piano carrier ed ElevenLabs con capacità concordata;
- 3CX/PBX, versione/licenza e partner identificati;
- ASN/IP/FQDN/porte scambiati e allowlist approvate;
- DNS con TTL compatibile col failover;
- CA/certificati TLS e procedura rotazione;
- PostgreSQL con backup PITR e restore testato;
- Redis con autenticazione, TLS e failover coerente;
- secret manager/KMS e identità workload;
- registry privato, scansione immagini e SBOM;
- Prometheus/log store/alert manager e on-call;
- runbook incident, change e rollback;
- DPA/privacy/retention/recording approvati.

## Artefatti e supply chain

1. eseguire installazione dal lockfile con runtime Node.js supportato;
2. eseguire lint, typecheck, unit, integration e security tests;
3. costruire immagini multi-stage senza dev dependencies;
4. eseguire come utente non-root dove possibile;
5. generare SBOM e scansione CVE/malware/secret;
6. firmare immagini e promuovere **lo stesso digest** da staging a produzione;
7. pin delle immagini PostgreSQL, Redis e FreeSWITCH a versioni/digest verificati;
8. conservare manifest, migration version e checksum config per release.

Non costruire sul nodo produzione e non usare tag mobili come `latest`.

## Configurazione

`.env.example` è un catalogo, non un secret store. In produzione iniettare valori a runtime. Variabili applicative principali (verificare sempre il file e il codice della release):

| Area            | Variabili                                                                                    | Regola produzione                                                     |
| --------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| runtime         | `NODE_ENV`, `API_HOST`, `API_PORT`, `LOG_LEVEL`, `TRUST_PROXY`                               | `NODE_ENV=production`; proxy trust solo CIDR noto                     |
| database        | `DATABASE_URL`                                                                               | TLS, utente least privilege, secret manager                           |
| Redis           | `REDIS_URL`                                                                                  | TLS/auth, rete privata, policy eviction adatta                        |
| admin           | `ADMIN_API_KEY`                                                                              | casuale, ruotata; preferire IAM proxy/RBAC                            |
| routing         | `ROUTING_API_KEYS_JSON`                                                                       | Bearer distinto per tenant, consegnato alla relativa auth connection  |
| internal        | `INTERNAL_AUTH_MODE`, `INTERNAL_SERVICE_TOKEN`, `INTERNAL_HMAC_KEY`, `HMAC_MAX_SKEW_SECONDS` | secret distinti; mTLS/rete privata                                    |
| token           | `ROUTE_TOKEN_TTL_SECONDS`, `ROUTE_TOKEN_USED_TTL_SECONDS`                                    | TTL breve misurato; used marker sufficiente al replay window          |
| directory       | `DIRECTORY_FUZZY_THRESHOLD`, `DIRECTORY_AMBIGUITY_DELTA`                                     | validare su dataset tenant, niente auto-match rischioso               |
| rate            | `API_RATE_LIMIT_MAX`, `API_RATE_LIMIT_WINDOW`                                                | per tenant/credential/IP dietro proxy attendibile                     |
| media           | `FREESWITCH_ESL_HOST`, `FREESWITCH_ESL_PORT`, `FREESWITCH_ESL_PASSWORD`, `WORKER_HEALTH_URL` | ESL interno; secret forte; health non pubblico                        |
| timeout         | `CONNECTOR_HEALTH_TIMEOUT_MS`, timeout dial/fallback                                         | bounded e coerenti tra layer                                          |
| metriche        | `METRICS_ENABLED`                                                                            | endpoint solo rete osservabilità                                      |
| credenziali PBX | `CREDENTIAL_ENCRYPTION_KEY`                                                                  | Base64url di 32 byte; key versionata/gestita da KMS, mai nel database |
| fallback        | `MAX_FALLBACK_ATTEMPTS`                                                                      | 1–10, coerente con validazione grafo e worker                         |

API e worker rifiutano in `NODE_ENV=production` i noti placeholder applicativi `dev-only-*` e la chiave AES demo. La pipeline/deployment deve inoltre rifiutare host `mock-pbx`, credenziali media `unused`, TLS/SRTP/ACL da laboratorio e qualunque secret non conforme prima di avviare FreeSWITCH. Non stampare config completa all'avvio.

## DNS e certificati

FQDN separati consigliati:

```text
voice.example.com      SIP gateway/SBC
api.voice.example.com  HTTPS tool/API
pbx.internal.example   PBX su VPN/rete privata
```

Certificati:

- SAN corrisponde al nome usato dal peer, non soltanto CN;
- catena completa, TLS 1.2+, cipher suite concordate;
- rinnovo automatizzato e alert 30/14/7 giorni;
- reload senza interruzione verificato in staging;
- chiavi private non montate in container non necessari;
- test follow-up REFER/BYE ElevenLabs dopo rinnovo.

Non usare IP nell'URI TLS se il certificato copre soltanto FQDN. NTP è obbligatorio per TLS, HMAC e correlazione eventi.

## Rete e firewall

Zone:

- **edge SIP**: SBC/FreeSWITCH signaling e media;
- **application**: API e worker;
- **data**: PostgreSQL e Redis;
- **PBX**: VPN/private link verso 3CX;
- **observability/admin**: metriche, log e accesso operatori.

Regole minime:

| Flusso                           | Porta                                        | Policy                                |
| -------------------------------- | -------------------------------------------- | ------------------------------------- |
| carrier/ElevenLabs ↔ SBC/gateway | SIP TCP/UDP `5060`, TLS `5061` secondo trunk | allowlist/digest, rate limit          |
| media peer ↔ gateway             | UDP `16384-16484` per nodo/config            | solo peer concordati quando possibile |
| worker → FreeSWITCH              | TCP ESL `8021`                               | private only, ACL + password          |
| API/worker → PostgreSQL          | TCP `5432`                                   | private SG, TLS, least privilege      |
| API/worker → Redis               | TCP `6379` o TLS endpoint                    | private SG, auth/TLS                  |
| ElevenLabs → API gateway         | HTTPS `443`                                  | tool credential + rate/WAF            |
| gateway → 3CX                    | SIP/RTP concordati                           | VPN/private link + allowlist          |
| Prometheus → services            | metrics/health                               | observability network only            |

Il range locale mock `16485-16585` non serve in produzione. Non esporre il mock PBX. Verificare le regole effettive del runtime container/Kubernetes/CNI e del cloud security group.

## Persistenza

### PostgreSQL

- primary/standby o servizio gestito multi-AZ;
- TLS obbligatorio e CA verificata;
- pool bounded per replica API;
- backup PITR, retention e copia cross-account secondo RPO;
- restore completo provato periodicamente;
- monitor replication lag, connessioni, lock, disk e autovacuum;
- account migration separato dall'account runtime quando possibile.

### Redis

Redis è nel percorso autorizzativo: senza Redis la readiness fallisce e nessun nuovo route token/handoff deve essere autorizzato. Usare replica/failover o servizio gestito; scegliere policy di memoria che non evicti silenziosamente token/nonce critici. Isolare keyspace e quote.

Non ripristinare token live da backup. Dopo perdita/failover eventuali token mancanti falliscono chiuso; l'agente deve ripetere lookup/conferma se ancora collegato.

## Migration e seed

Non eseguire seed demo in produzione. Procedura:

1. backup/PITR marker e verifica spazio;
2. eseguire migration una sola volta con job/lock dedicato;
3. migration backward-compatible prima del rollout applicativo;
4. verificare schema/versione e indici;
5. distribuire API/worker;
6. applicare cleanup incompatibili soltanto in release successiva.

Le migration distruttive richiedono piano separato. Il rollback dell'immagine non annulla automaticamente lo schema: mantenere compatibilità N/N-1 o una migration down provata su copia.

## Bootstrap del tenant

Per ogni tenant produzione:

1. creare tenant e mapping DID + trunk autenticato;
2. creare connector con secret cifrato e pattern destinazioni;
3. creare destinazioni, fallback aciclici e timeout;
4. importare directory e alias verificati dal referente aziendale;
5. impostare default fallback e stato attivo;
6. configurare agente/trunk ElevenLabs dedicato o scope corretto;
7. eseguire test cross-tenant negativi prima di attivare il DID;
8. ottenere sign-off su Caller ID, orari, privacy e fallback.

Iniziare con una allowlist di DID e destinazioni piccola; non importare numeri pubblici o SIP URI se non necessari.

## Scaling API e worker

L'API HTTP è scalabile orizzontalmente dietro un load balancer se stato/idempotenza restano su PostgreSQL/Redis. Readiness deve rimuovere una replica non pronta. Impostare timeout LB superiori al tool ma bounded; non retry automatici non idempotenti.

Il worker/ESL è stateful rispetto a un media node. Pattern consigliato:

- una ownership esplicita worker ↔ FreeSWITCH node;
- eventi con media node ID e call UUID;
- lease/leader election se più worker possono connettersi allo stesso node;
- deduplica event ID e transizioni idempotenti;
- nessun doppio originate in failover;
- health separato su `:3001`, non pubblico.

Se l'implementazione della release non include lease/leader election multi-worker, distribuire una sola replica worker per FreeSWITCH e non dichiarare active-active.

## Scaling FreeSWITCH

Capacità per nodo dipende da CPS, chiamate simultanee, codec/transcoding, SRTP, registrazioni, CPU, NIC, RTP port range e file descriptor. Fare load test con audio e durata realistici.

Ogni chiamata può avere contemporaneamente:

- gamba carrier;
- gamba ElevenLabs;
- gamba PBX durante handoff;
- breve sovrapposizione di fallback se prevista.

Il numero di sessioni FreeSWITCH non coincide col numero di chiamanti. Dimensionare RTP ports con margine, evitare overcommit CPU per transcoding e monitorare `sessions`, `sessions-per-second`, jitter, packet loss e rejected sessions.

### Drenaggio

Prima di aggiornare un media node:

1. rimuoverlo dalle nuove route carrier/SBC;
2. impostare stato `draining` e bloccare nuove originate;
3. attendere chiamate attive fino a timeout operativo;
4. gestire le residue secondo change policy, senza kill silenzioso;
5. aggiornare, verificare SIP/ESL/RTP/health;
6. reinserire con una percentuale canary.

Un rolling update Kubernetes senza drain SIP applicativo tronca le chiamate.

## SBC e bilanciamento SIP

Un normale L4 load balancer può non rispettare route set/dialog e RTP. L'SBC deve:

- mantenere affinità per Call-ID/dialog e transazioni;
- inviare richieste in-dialog allo stesso node;
- riscrivere Contact/Record-Route/SDP in modo coerente;
- controllare health SIP reale (OPTIONS), non soltanto TCP connect;
- proteggere da scan/flood/malformed messages;
- supportare TLS/SRTP e certificati richiesti;
- mantenere Caller ID/privacy policy.

Testare failover durante nuove chiamate e documentare che le chiamate sul nodo guasto possono cadere.

## Osservabilità e SLO

Definire SLI/SLO prima del go-live:

- disponibilità di ingresso e answer rate AI;
- p95/p99 setup time gateway → AI;
- p95 directory resolution;
- percentuale transfer requested → bridged;
- busy/no-answer separati da errori tecnici;
- invalid/replay token;
- PBX/ElevenLabs SIP failure per codice/cause;
- chiamate attive, CPS e saturazione canali;
- RTP packet loss/jitter/one-way audio signal;
- PostgreSQL/Redis/ESL health.

Alert iniziali:

- readiness fallita > 2 minuti;
- Redis/DB/ESL disconnect;
- spike 401/403/invalid token/replay;
- 5xx API e SIP 5xx oltre baseline;
- transfer success sotto soglia;
- canali/CPU/RTP ports > 80%;
- zero traffico quando atteso o CPS anomalo;
- certificati/secret in scadenza;
- backup/restore job fallito.

Dashboard non deve mostrare numeri o nomi senza autorizzazione.

## Backup e disaster recovery

Definire RPO/RTO per:

- PostgreSQL directory/config/audit;
- configurazione FreeSWITCH/SBC;
- secret/KMS metadata;
- dashboard/alert e IaC.

Redis token live non è un asset da ripristinare. In DR:

1. fermare origination sul sito incoerente;
2. promuovere database secondo runbook e verificare schema;
3. avviare Redis vuoto/consistente;
4. distribuire API/worker/media con gli stessi secret versionati;
5. aggiornare route carrier/SBC/DNS;
6. testare call/lookup/handoff/fallback con DID di controllo;
7. riaprire gradualmente.

Eseguire esercitazione almeno periodica; un backup mai ripristinato non è una strategia DR verificata.

## Rollout

### Gate staging

- test automatici verdi e migration su copia;
- SIPp/local contract verdi;
- chiamata reale carrier → gateway → ElevenLabs;
- REFER con `X-Route-Token` catturato e validato;
- 3CX answer/busy/no-answer/reject/fallback;
- Caller ID/privacy, TLS/SRTP, DTMF e audio bidirezionale;
- hangup/race, carico e soak;
- security negative tests e cross-tenant;
- alert e runbook verificati.

### Canary

1. un DID/tenant interno o piccola percentuale;
2. osservare almeno una finestra di traffico rappresentativa;
3. confrontare SLI con baseline;
4. espandere per step con stop condition automatiche;
5. mantenere route di emergenza verso operatore/IVR approvato.

## Rollback

Trigger: aumento failure, audio degradato, token/header non propagato, loop, toll-fraud signal, cross-tenant o perdita audit.

Ordine:

1. interrompere nuove chiamate alla release/tenant interessato;
2. drenare media node quando possibile;
3. ripristinare immagine/config precedente compatibile con schema;
4. se il problema è esterno, instradare il DID al fallback business approvato;
5. non riabilitare token consumati;
6. verificare una chiamata sintetica end-to-end;
7. documentare evento e decisioni.

Un rollback non deve reintrodurre secret revocati o migration incompatibili.

## Checklist go-live

- [ ] FQDN, DNS, TLS/SRTP e remote domains verificati.
- [ ] Rete privata per PBX/data/ESL e firewall testato negativamente.
- [ ] Nessun mock, seed demo, host `mock-pbx`, credenziale `unused` o default dev.
- [ ] Tool routing autenticato; admin dietro IAM/MFA.
- [ ] Migration applicata e backup/restore verificati.
- [ ] Tenant/DID/directory/fallback approvati e isolati.
- [ ] ElevenLabs REFER custom header validato end-to-end.
- [ ] 3CX reale validato nella versione/licenza target.
- [ ] Capacità carrier/ElevenLabs/3CX/FreeSWITCH dimensionata.
- [ ] Drain, canary e rollback provati.
- [ ] SLO, dashboard, alert e on-call attivi.
- [ ] Incident response, privacy e retention approvati.

Finché i due gate esterni ElevenLabs e PBX non sono completati, il deployment è uno staging tecnico, non un centralino di produzione validato.

# Sicurezza

## Obiettivi e modello di minaccia

Il gateway protegge quattro asset principali: capacità di originare chiamate (toll fraud), isolamento tenant e directory, credenziali di trunk/PBX, e contenuto/metadati delle chiamate. Gli input da PSTN, SIP, modello vocale, webhook e API amministrative sono non fidati fino a validazione.

Avversari considerati:

- scanner SIP e attori Internet che tentano registrazione, relay o chiamate premium;
- chiamante che usa prompt injection/social engineering per ottenere un interno o alterare la destinazione;
- token route intercettato, alterato o riusato;
- peer SIP che falsifica Caller ID, tenant o header;
- credenziale API/service compromessa;
- amministratore di un tenant che tenta accesso cross-tenant;
- dipendenza/immagine compromessa o configurazione errata;
- insider o operatore che accede a log, PCAP o segreti oltre il necessario.

Non è un obiettivo di Docker Compose offrire una frontiera Internet production-grade. Per produzione sono necessari segmentazione, secret manager, TLS/SRTP verificati, backup, patching e spesso un SBC/WAF/API gateway.

## Invarianti di sicurezza

1. ElevenLabs non sceglie mai dial string, interno, numero pubblico, dominio, trunk o connector.
2. Il REFER punta soltanto a `sip:handoff@<dominio-gateway>`.
3. La destinazione tecnica è restituita soltanto dall'API interna autenticata, dopo consumo atomico del token.
4. Token, call, correlation e tenant devono coincidere.
5. Ogni query e relazione dati è scoped al tenant; un ID globale non elimina il controllo tenant.
6. Le identità SIP sono attendibili soltanto dopo autenticazione/allowlist del trunk.
7. Redis, PostgreSQL ed ESL non sono pubblici.
8. Password, token completi, audio e PII non necessaria non entrano nei log.

## Route token

### Generazione e storage

L'implementazione genera 32 byte casuali con CSPRNG e li codifica Base64url senza padding (43 caratteri). Il valore consegnato a ElevenLabs non viene persistito: Redis usa una chiave derivata da SHA-256 e memorizza claims e TTL. Un fingerprint di 12 cifre esadecimali del digest può essere usato per correlazione; non è un'autorizzazione.

Claims:

```text
tenantId, callId, correlationId, destinationId, connectorId,
fallbackDestinationId, issuedAt, expiresAt, nonce
```

Il TTL è `ROUTE_TOKEN_TTL_SECONDS` (default 60, intervallo applicativo 10–300 secondi). Sceglierlo sulla latenza reale di conferma/REFER, mantenendolo minimo. Un marker `used` resta per `ROUTE_TOKEN_USED_TTL_SECONDS` per distinguere/rilevare replay senza conservare il token.

### Consumo atomico

Uno script Redis verifica marker di uso, esistenza e binding, copia le claims, crea il marker e cancella la chiave live nella stessa operazione. Quindi due validate concorrenti possono produrre al massimo un successo. La destinazione non viene originata prima del risultato `valid`.

Il token è vincolato anche al `correlationId`, oltre a tenant e call. Un mismatch non deve consumare il token valido per la chiamata legittima; va rate-limited e allertato per evitare probing.

### Regole operative

- token HTTP solo nel body HTTPS, mai URL/query; sul REFER il carrier primario è il solo header dedicato `X-Route-Token`, osservato da Sofia prima del transfer e protetto da TLS;
- nessun token in prompt, first message, analytics, log, metriche, tracing baggage o error report;
- header singolo, charset Base64url e lunghezza esatta; CR/LF/NUL rifiutati;
- il solo fallback ammesso è l'unico parametro SIP URI `x-route-token=<43 Base64url>` sul target `handoff` fisso, dopo validazione esplicita dell'interoperabilità ElevenLabs/SBC;
- nessun retry del REFER con un token già consumato;
- un errore di dial dopo il consumo usa fallback interno, non “riattiva” il token;
- rotazione/flush Redis durante chiamate attive fallisce chiuso: nessun handoff senza record;
- risposte pubbliche non distinguono in dettaglio inesistente/alterato/scaduto/usato.

Un route token è una bearer capability a vita breve: TLS resta necessario anche se è monouso.

## Autenticazione HTTP

### API amministrative

Le rotte `/api/v1/admin/*` richiedono `x-api-key: $ADMIN_API_KEY`. In sviluppo è un controllo minimo. In produzione:

- porle dietro identity-aware proxy/VPN;
- autenticare utenti individuali con MFA e RBAC per tenant;
- non condividere una chiave tra operatori;
- loggare audit di create/update/delete senza valori segreti;
- limitare IP/rate e disabilitare CORS non necessario;
- ruotare la chiave e revocare rapidamente.

Le password connector sono write-only. Le risposte non includono `password` né `encrypted_password`.

### API interne: service token

Header:

```http
Authorization: Bearer <INTERNAL_SERVICE_TOKEN>
```

Il confronto deve essere constant-time dopo verifica di lunghezza. Il token ha almeno 256 bit casuali, scope solo worker/media, viene trasmesso su TLS o rete privata autenticata e ruotato. Non riusare chiave admin, ElevenLabs o PBX.

Questa è la modalità più semplice per il worker/FreeSWITCH controller. Aggiungere mTLS in produzione per legare anche l'identità del workload.

### API interne: HMAC

Header:

```http
X-Timestamp: <Unix seconds>
X-Nonce: <random unique value>
X-Signature: <lowercase hex HMAC-SHA256>
```

Canonical string:

```text
${timestamp}\n${nonce}\n${METHOD_UPPER}\n${path_with_query}\n${sha256_hex(canonical_body)}
```

Firma:

```text
hex(HMAC-SHA256(INTERNAL_HMAC_KEY, canonical_string))
```

Il body JSON viene parsato e serializzato in forma stabile con chiavi ordinate dalla stessa implementazione condivisa client/server; ordine e spaziatura sul wire non cambiano il digest. Per body vuoto usare il digest della sequenza concordata dall'implementazione. `path_with_query` include path e query esatti, senza host, con la stessa normalizzazione su entrambi i lati.

Il server:

1. rifiuta header mancanti, duplicati o oltre limite;
2. verifica timestamp entro `HMAC_MAX_SKEW_SECONDS` (default 60);
3. calcola la firma e confronta constant-time;
4. dopo una firma valida, riserva SHA-256 del nonce in Redis con `SET NX EX` per `2 × HMAC_MAX_SKEW_SECONDS`;
5. lega il tenant dall'header `x-tenant-id` allo scope della credenziale/configurazione;
6. non logga chiave, firma completa o body sensibile.

La `SET NX` rende concorrenti due richieste firmate uguali: soltanto una può riservare il nonce, l'altra riceve `replay_detected`. Sincronizzare NTP e monitorare drift.

`INTERNAL_AUTH_MODE` vale `service_token`, `hmac` o `either`. Il worker usa Bearer in `service_token`/`either` e firma ogni richiesta in `hmac`; signer e verifier condividono la canonicalizzazione. `either` facilita migrazione/rotazione ma amplia le credenziali valide; in produzione scegliere una modalità primaria e disabilitare quella non usata. HMAC non cifra il body: richiede comunque TLS/rete privata.

### Routing tool ElevenLabs

`resolve-destination` e `resolve-by-id` richiedono un Bearer routing, oltre a schema e rate limit. In sviluppo `ROUTING_API_KEY` mantiene semplice il demo; in produzione `ROUTING_API_KEYS_JSON` è obbligatorio e associa una chiave distinta a ogni slug tenant. Il tool deve inviare quello slug canonico in `tenant_id`. Quando la mappa è presente la chiave globale è disabilitata e una credenziale non autentica richieste per un altro tenant. Configurare la chiave tramite secret/workspace auth connection ElevenLabs, mai nel prompt, e non riusare chiavi admin/interne. Se il piano offre IP statici, l'allowlist è defense-in-depth e va mantenuta secondo documentazione/supporto, non come unico controllo.

## Autorizzazione e multi-tenancy

### Determinazione tenant

Per le chiamate, il tenant deriva da una combinazione configurata di trunk autenticato e called number. Header privati sono validi soltanto se inseriti da un SBC fidato. Il campo `tenant_id` nel body del tool deve coincidere con la sessione già creata; non crea lo scope.

Per le API admin/interne, l'identità autenticata e `x-tenant-id` vengono confrontate. Un ID di altro tenant risponde come non trovato, senza enumerazione.

### Controlli dati

- tutte le tabelle tenant-owned contengono `tenant_id`;
- foreign key composite impediscono connector, destinazione, reparto, employee e fallback cross-tenant;
- repository/query includono sempre tenant;
- cache key e Redis claim includono tenant/call;
- export, log e metriche non mescolano tenant;
- test negativi provano ID/token/connector di un altro tenant.

Per defense-in-depth in grandi deployment, valutare PostgreSQL Row Level Security con session context non falsificabile. Non dichiararla attiva se le policy non sono presenti e testate.

## Sicurezza SIP

### Frontiera

Esporre solo i profili/porte necessari. In produzione un SBC o firewall SIP dovrebbe:

- allowlistare carrier/ElevenLabs/PBX per trunk e direzione;
- applicare rate/connection/message size limit;
- normalizzare ma non “riparare” input malevolo;
- bloccare domini, Request-URI e metodi non previsti;
- proteggere topology/address e terminare TLS quando architetturalmente approvato;
- esportare log senza SDP/audio/credenziali.

### Autenticazione e identità

- TLS 1.2+ e SRTP in produzione quando interoperabili e verificati;
- SIP Digest con secret unico o IP ACL su rete privata/VPN;
- P-Asserted-Identity/Remote-Party-ID attendibili solo da peer autenticato;
- Caller ID normalizzato, privacy rispettata, spoofing non propagato;
- certificati verificati per nome, catena, scadenza e revoca secondo policy;
- `Contact`, Via e SDP non possono pubblicizzare IP Docker/privati verso peer Internet.

### Prevenzione injection e toll fraud

Rifiutare:

- CR, LF, NUL, percent-encoding ambiguo e Unicode non previsto negli header di routing;
- header duplicati critici (`X-Route-Token`, PAI) o oltre limite;
- `Refer-To` con user diverso da `handoff` o dominio/porta non allowlisted;
- schemi o parametri URI non previsti: l'unica eccezione è esattamente `x-route-token=([A-Za-z0-9_-]{43})` sul target handoff fisso, senza altri parametri;
- destinazioni con `@`, `:`, `;`, `%`, wildcard o prefissi pubblici quando è atteso un interno numerico;
- `Max-Forwards` esaurito, CSeq/dialog incoerenti e metodi fuori policy;
- REGISTER/INVITE da peer non assegnati;
- SDP con range/indirizzi non ammessi quando la policy media lo consente.

Il connector riceve un oggetto `AuthorizedDestination` dal backend e applica un pattern allowlist. Non concatena input LLM in `sofia/gateway/...` o shell. Le destinazioni `public_number`, `sip_uri`, `external_api` richiedono policy amministrativa separata; non abilitarle nel tenant demo senza necessità.

### REFER

Accettare REFER soltanto sulla gamba ElevenLabs attiva e autenticata. Verificare dialog, user/host fissi e token. Non seguire automaticamente un'altra URI dal `Refer-To`, `Referred-By`, `Contact` o header custom. La presenza di un token non rende valida una richiesta arrivata da qualunque peer.

Il percorso header-only è implementato e testato localmente anche se FreeSWITCH 1.10.12 non copia l'header custom sul caller channel. La gamba AI viene creata con `sip_watch_headers=X-Route-Token`; prima del transfer Sofia emette `CUSTOM sofia::notify_watched_header`. Il worker accetta l'evento soltanto se metodo REFER, direzione outbound, gateway ElevenLabs, watcher/transfer context, formato del token, UUID distinti e correlati delle gambe AI/A, call ID, correlation ID e tenant coincidono con il contesto atteso.

L'osservazione viene conservata in una cache locale limitata per 10 secondi di default e può essere consumata una sola volta. Il dialplan parcheggia soltanto una chiamata già abilitata dal percorso DID con `allow_watched_handoff=true`, destinazione `handoff` e marker `handoff_token_source=watched_header`; il worker richiede inoltre source UUID, `transfer_source_uuid`, call/correlation/tenant e tutti gli altri marker coerenti. Entry assente, scaduta, confliggente o già consumata, oppure qualunque mismatch sul park, causa il kill fail-closed con `CALL_REJECTED` prima di validazione API e originate PBX.

Il fallback locale testato porta il token in `Refer-To: <sip:handoff@<gateway>;x-route-token=<token>>`; Sofia espone il solo parametro come `sip_h_X-FS-Refer-Params` e il dialplan applica una regex ancorata di 43 caratteri. Il valore non entra nella dial string e resta vincolato a call, correlation e tenant dall'API. L'interpolazione/preservazione di questo parametro da parte di ElevenLabs o di un SBC è un gate esterno separato.

Anche per il percorso primario rimane un gate esterno: verificare che il reale account/release ElevenLabs invii un unico `X-Route-Token` dinamico e integro. Se non lo fa, non allargare il parser né fare fallback a una dial string libera; correggere il provider o usare una trasformazione SBC strettamente vincolata, sottoposta a threat model e test.

### DoS e risorse

- limite chiamate per trunk/tenant e totale;
- CPS rate limit con burst controllato;
- timeout INVITE, media, ring e sessione;
- limite dimensione SIP/SDP/header e numero codec;
- circuit breaker per PBX/ElevenLabs indisponibili;
- quote Redis/DB e pool bounded;
- allarme su canali, CPU transcoding, RTP ports e file descriptor.

## Rete

Matrice minima:

| Sorgente                | Destinazione                | Porte                                   | Esposizione                       |
| ----------------------- | --------------------------- | --------------------------------------- | --------------------------------- |
| carrier/SBC autorizzato | FreeSWITCH                  | SIP 5060/5061 + RTP 16384-16484         | pubblica filtrata                 |
| FreeSWITCH              | ElevenLabs                  | SIP TLS/TCP + RTP/SRTP come documentato | egress allowlist quando pratico   |
| FreeSWITCH              | 3CX                         | SIP + RTP concordati                    | rete privata/VPN                  |
| worker                  | FreeSWITCH                  | ESL 8021                                | solo rete interna                 |
| API/worker              | PostgreSQL 5432, Redis 6379 | TCP                                     | solo rete dati interna            |
| ElevenLabs tool         | API/reverse proxy           | HTTPS 443                               | pubblica autenticata/rate-limited |
| Prometheus              | API                         | HTTP metrics                            | rete observability                |

Non pubblicare `5432`, `6379`, `8021` o health worker su Internet. Su host Docker, verificare anche regole create dal runtime container, non soltanto il firewall host.

## Segreti e cifratura

### Sviluppo

`.env` è locale, ignorato da Git e contiene solo secret demo sostituiti. I default `dev-only-*` devono causare un errore o alert in `NODE_ENV=production`. Non usare valori di `.env.example` fuori dal laboratorio.

### Produzione

- secret manager/KMS (Vault, AWS Secrets Manager, GCP Secret Manager, Azure Key Vault o equivalente);
- identità workload e secret montati/iniettati a runtime, non baked nelle immagini;
- separazione dev/staging/prod e tenant ad alto rischio;
- rotazione documentata di DB, Redis, ESL, admin, internal HMAC/token, SIP Digest e API provider;
- envelope encryption delle password connector con una key KMS/versionata;
- backup cifrati e chiavi separate dai backup;
- audit di accesso e principio least privilege.

L'implementazione usa `CREDENTIAL_ENCRYPTION_KEY` (32 byte Base64url), AES-256-GCM, IV casuale di 12 byte e un envelope `v1.<iv>.<tag>.<ciphertext>`. `encrypted_password` non è semplice Base64. L'envelope versione il formato, ma la release corrente non memorizza un key ID KMS: una rotazione richiede procedura di decrypt/re-encrypt controllata prima di rimuovere la vecchia chiave. Una chiave compromessa richiede re-encryption di tutte le credenziali interessate.

## Logging, metriche e tracing

Campi ammessi: timestamp, level, service, event, correlation ID, call ID applicativo, tenant ID, stato, connector ID, cause normalizzata, durata, token fingerprint breve.

Redigere/rimuovere:

- `route_token`, `X-Route-Token`, `Header-Value` e l'intero evento watched-header; il worker deve registrare soltanto UUID/metadata e motivi di rifiuto, mai il token;
- intero `Refer-To` quando contiene il fallback `x-route-token`, Authorization, cookie, API/HMAC keys e signature;
- password SIP/ESL/DB e header Digest;
- Caller ID completo dove non necessario (mascherare/hash con chiave separata);
- email, trascrizioni, nomi e payload directory oltre l'audit necessario;
- SDP completo, PCAP e audio;
- stack/errori che includono config o query sensibili.

Le label Prometheus devono essere a bassa cardinalità: tenant aggregato se policy lo consente, connector type, esito e cause. Mai call ID, numero o employee ID.

Proteggere log store con RBAC, cifratura, retention e alert di accesso. `debug` non è un livello permanente in produzione.

## Privacy e conservazione

Caller ID, nomi, trascrizioni, conversation ID e metadati sono dati personali. Definire base giuridica, informativa, ruoli titolare/responsabile, DPA con provider, regione dati e retention con il responsabile privacy. Questa guida non è consulenza legale.

- raccogliere solo dati necessari al routing;
- disabilitare registrazione audio salvo requisito approvato;
- separare audit tecnico da transcript provider;
- scadenza breve per stato effimero;
- retention esplicita per CallSession/CallEvent/log/backup;
- processo per accesso/cancellazione compatibile con obblighi di audit;
- non usare chiamate reali nei test senza autorizzazione.

## Sicurezza immagini e dipendenze

- immagini pin per digest/versione, registry attendibile e scansione CVE;
- utente non-root per servizi applicativi; capability minime per media server;
- filesystem read-only dove possibile, tmpfs per temporanei;
- SBOM e aggiornamento Node.js/PostgreSQL/Redis/FreeSWITCH;
- lockfile verificato, installazione riproducibile, niente package lifecycle non necessario;
- firma/provenance artefatti e CI con secret scanning;
- nessun compiler/debugger nell'immagine runtime salvo necessità.

## Backup e ripristino

PostgreSQL richiede backup point-in-time e restore testato. Redis route-token è stato effimero: non ripristinare token live da backup per evitare riuso; dopo failover i token persi falliscono chiuso e la chiamata deve ripetere una risoluzione sicura. Proteggere configurazioni FreeSWITCH e mapping trunk come codice/segreti separati.

## Incident response

In caso di sospetto toll fraud o secret leak:

1. bloccare ingress/egress del trunk interessato e ridurre canali a zero se necessario;
2. revocare/ruotare credenziali senza cancellare evidenze;
3. invalidare token Redis live e nonce, accettando il fallimento delle chiamate attive;
4. conservare log/PCAP necessari in storage protetto con chain of custody;
5. cercare call/correlation/fingerprint e chiamate anomale, non token completi;
6. notificare carrier, PBX/provider e stakeholder privacy secondo piano;
7. correggere causa, ripetere test di abuso e riaprire gradualmente;
8. produrre postmortem e controlli preventivi.

## Checklist pre-produzione

- [ ] Nessun default `dev-only-*`, host `mock-pbx` o credenziale `unused` nel deployment.
- [ ] Routing tool autenticato, rate-limited e scoped.
- [ ] Admin dietro MFA/RBAC/VPN; chiave singola non esposta.
- [ ] API interne su rete privata + service token/HMAC; mTLS valutato.
- [ ] PostgreSQL, Redis ed ESL non pubblici.
- [ ] SIP ACL/digest, target allowlist e toll-fraud negative tests passano.
- [ ] TLS/SRTP verificati da trace; certificati e rotazione monitorati.
- [ ] Token replay, race, scadenza e cross-tenant testati.
- [ ] Header/log/metriche redatti; debug disabilitato.
- [ ] Backup e restore provati; Redis token non ripristinati.
- [ ] Patch/CVE/SBOM e penetration test completati secondo rischio.
- [ ] Privacy, retention e registrazione approvate.
- [ ] Runbook incident e contatti carrier/ElevenLabs/3CX disponibili.

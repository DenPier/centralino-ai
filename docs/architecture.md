# Architettura

## Scopo e stato di validazione

Questo progetto implementa un gateway voce multi-tenant che separa l'agente AI dal PBX aziendale. Il numero pubblico termina preferibilmente sul gateway; il gateway crea una seconda gamba SIP verso ElevenLabs e, dopo la risoluzione applicativa della destinazione, crea una terza gamba verso il PBX selezionato.

La documentazione usa tre etichette:

- **locale**: comportamento verificabile con Docker Compose, API, FreeSWITCH e mock PBX del repository;
- **contratto**: interfaccia o comportamento previsto dal progetto, da verificare contro il codice e la configurazione della release in uso;
- **richiede ambiente esterno**: dipende da account, licenza, piano, rete o versione di ElevenLabs, carrier o PBX reali e non è certificato dai test locali.

L'interoperabilità reale con ElevenLabs, 3CX e un carrier è **richiede ambiente esterno**. Il mock PBX prova il contratto SIP e i casi funzionali locali, non sostituisce un collaudo con i prodotti e la rete di produzione.

## Decisione architetturale

```mermaid
flowchart LR
    Caller[Chiamante PSTN] --> Carrier[Carrier / numero pubblico]
    Carrier -->|SIP + RTP/SRTP| FS[FreeSWITCH<br/>B2BUA e media gateway]
    FS -->|nuova gamba SIP + RTP/SRTP| EL[ElevenLabs Agent]
    EL -->|HTTPS tool<br/>nomi/reparti, mai interni| API[Fastify API]
    API --> PG[(PostgreSQL)]
    API --> Redis[(Redis<br/>route token monouso)]
    EL -->|SIP REFER a handoff fisso<br/>+ X-Route-Token| FS
    FS -->|ESL/eventi e validazione interna| Worker[Worker di orchestrazione]
    Worker -->|HTTPS autenticato| API
    Worker -->|comandi ESL| FS
    FS -->|nuova gamba SIP + RTP/SRTP| Adapter[Trunk / adapter SIP]
    Adapter --> PBX[3CX o altro PBX]
    PBX --> Dest[Interno / coda / gruppo]
    API --> Metrics[/metriche e log strutturati/]
    Worker --> Metrics
    FS --> Metrics
```

Questa è deliberatamente una topologia **carrier → gateway → AI → gateway → PBX**. La topologia carrier → 3CX → AI → 3CX resta una possibile migrazione temporanea, ma introduce dipendenza dal PBX, due attraversamenti del suo dialplan e maggior rischio di loop e manipolazione del Caller ID; non è la modalità primaria.

Nel profilo Docker Compose locale, sia il gateway `elevenlabs` sia il gateway `pbx` puntano al mock PBX per permettere test senza credenziali. La topologia esterna del diagramma si realizza soltanto sostituendo il primo con un trunk ElevenLabs reale e il secondo con il PBX di staging/produzione.

## Perché FreeSWITCH

FreeSWITCH è scelto perché il problema è telefonico e media-intensive: deve essere un B2BUA a terminare dialoghi SIP distinti, negoziare SDP, ancorare RTP, gestire codec, early media, ringback, hold, timeout, BYE/CANCEL e trasferimenti. Queste responsabilità non appartengono al backend Node.js.

La scelta offre:

- un B2BUA maturo invece di un SIP server scritto ad hoc;
- controllo applicativo tramite Event Socket Library (ESL);
- dialplan XML limitato alle decisioni telefoniche e orchestrazione nel worker;
- isolamento dei dialoghi carrier, ElevenLabs e PBX;
- media relay e transcoding PCMA/PCMU, con G.722 opzionale;
- un percorso naturale verso TLS, SRTP, ACL e profili SIP separati.

Asterisk sarebbe tecnicamente adatto, ma sostituirlo richiederebbe un adapter di controllo AMI/ARI e configurazione dialplan equivalente. Dominio, directory, token e `PBXConnector` non devono cambiare.

## Separazione esplicita tra control plane e media plane

```mermaid
flowchart TB
    subgraph CP[Control plane]
        API[API Fastify<br/>directory, token, admin]
        Worker[Worker<br/>orchestrazione chiamate]
        PG[(PostgreSQL)]
        Redis[(Redis)]
        ESL[ESL 8021<br/>rete privata]
        API <--> PG
        API <--> Redis
        Worker --> API
        Worker <--> ESL
    end

    subgraph MP[Media e signaling plane]
        SIP1[SIP carrier]
        SIP2[SIP ElevenLabs]
        FS[FreeSWITCH B2BUA]
        SIP3[SIP PBX]
        RTP[RTP/SRTP ancorato]
        SIP1 <--> FS
        SIP2 <--> FS
        FS <--> SIP3
        FS --- RTP
    end

    ESL --> FS
    FS -. eventi normalizzati .-> Worker
```

Il **control plane** decide _chi_ può essere chiamato, valida tenant e token, applica fallback e persiste stato. Non elabora audio e non accetta dial string dal modello.

Il **media/signaling plane** decide _come_ stabilire e collegare le gambe SIP. FreeSWITCH vede gli indirizzi tecnici, ma non decide autonomamente la destinazione aziendale: riceve una destinazione già autorizzata dal control plane.

La separazione è un confine di sicurezza:

- ElevenLabs riceve solo identità astratte e un token opaco;
- l'endpoint pubblico non restituisce interni, trunk, host o credenziali;
- solo il componente SIP autorizzato può chiamare `/api/v1/internal/handoff/validate` e ottenere la destinazione tecnica;
- ESL, PostgreSQL e Redis non sono esposti a Internet;
- il SIP REFER può puntare solo all'alias fisso `sip:handoff@<dominio-gateway>`.

## Componenti e responsabilità

| Componente                                         | Responsabilità                                                     | Non deve fare                                            |
| -------------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------- |
| FreeSWITCH                                         | SIP B2BUA, SDP/RTP, bridge, ringback, hold, hangup, eventi         | matching nomi, fidarsi del Refer-To, leggere il database |
| API Fastify (`:3000`)                              | routing, directory, token, CRUD admin, health/readiness, metriche  | terminare SIP o RTP                                      |
| Worker (`health :3001`)                            | consumare eventi, comandare FreeSWITCH via ESL, fallback e cleanup | esporre endpoint pubblici o credenziali PBX              |
| PostgreSQL (`:5432`, rete privata)                 | tenant, directory, destinazioni, connector, sessioni ed eventi     | stato atomico dei token a breve vita                     |
| Redis (`:6379`, rete privata)                      | TTL, consumo atomico monouso, nonce/replay                         | archivio permanente della directory                      |
| Generic SIP / 3CX connector                        | normalizzare destinazione, policy Caller ID, cause SIP e feature   | accettare URI o numeri proposti dal modello              |
| Mock PBX (`mock-pbx:5060`, host opzionale `:5070`) | scenari locali answer/busy/no-answer/reject/delay                  | dimostrare compatibilità con 3CX reale                   |

Porte locali previste: SIP gateway UDP/TCP `5060`, TLS `5061`, ESL interno `8021`, RTP gateway `16384-16484`, RTP mock `16485-16585`. In produzione le porte dati non vanno pubblicate indiscriminatamente; vedere [production-deployment.md](production-deployment.md).

## Mappa del repository

| Percorso                   | Ruolo                                                                   |
| -------------------------- | ----------------------------------------------------------------------- |
| `apps/api/`                | Fastify, repository PostgreSQL, Redis token, auth, admin, metriche      |
| `apps/worker/`             | controller ESL, eventi, handoff, dial/fallback e health del media plane |
| `packages/domain/`         | entità, matching, macchina a stati e fallback puri/testabili            |
| `packages/pbx-connectors/` | policy generic SIP/3CX, interfacce e placeholder espliciti              |
| `sip/freeswitch/`          | profili Sofia, dialplan, ESL e media gateway                            |
| `sip/mock-pbx/`            | PBX SIP locale deterministico                                           |
| `database/migrations/`     | schema PostgreSQL                                                       |
| `database/seeds/`          | tenant e directory demo, solo sviluppo/test                             |
| `tests/`                   | unit/integration e scenari SIPp                                         |

Se un percorso opzionale non è presente nell'artefatto distribuito, non dedurne una funzione runtime: verificare immagine, manifest e test della release.

## Confini di fiducia

1. **Internet/carrier → gateway SIP**: traffico non fidato finché trunk, IP/digest, dominio, numero chiamato e limiti non sono validati.
2. **Gateway → ElevenLabs**: trunk dedicato; gli header sono metadati non autorevoli. Il tenant è determinato prima dal gateway.
3. **ElevenLabs → API routing**: Bearer per tenant da `ROUTING_API_KEYS_JSON` in produzione (`ROUTING_API_KEY` solo demo); input LLM comunque non fidato, soggetto a schema, limiti, rate limit e scope di chiamata.
4. **REFER ElevenLabs → gateway**: richiesta non autorevole. Un token valido e legato a call/tenant è l'unica autorizzazione alla destinazione.
5. **Worker → API interna**: rete privata più Bearer token o HMAC; in produzione è raccomandato anche mTLS.
6. **Gateway → PBX**: trunk autenticato e allowlist reciproca. Il PBX accetta identità assertite solo dal gateway.

## Identità della chiamata e multi-tenancy

Una chiamata mantiene identificatori distinti:

- `Call-ID` SIP, diverso per ogni gamba B2BUA;
- `call_id` applicativo stabile e non scelto da ElevenLabs;
- `correlation_id` per log, eventi e richieste;
- `tenant_id` determinato da DID, trunk, dominio o mapping carrier;
- eventuale `conversation_id` ElevenLabs, informativo e non autorizzativo.

Il gateway conserva la relazione tra le gambe; non assume che il `Call-ID` ricevuto nel REFER coincida con quello del carrier. Ogni query applicativa include sempre il tenant. Chiavi, indici univoci e repository devono applicare lo scope tenant anche quando l'ID è globalmente un UUID.

Priorità consigliata per determinare il tenant:

1. mapping del trunk autenticato più numero chiamato normalizzato;
2. dominio SIP assegnato al tenant;
3. header privato inserito da un SBC fidato;
4. mai un campo libero proveniente dal chiamante o dal modello.

## Modello dati

```mermaid
erDiagram
    TENANT ||--o{ PBX_CONNECTOR_CONFIGURATION : owns
    TENANT ||--o{ DEPARTMENT : owns
    TENANT ||--o{ EMPLOYEE : owns
    TENANT ||--o{ DESTINATION : owns
    DEPARTMENT ||--o{ EMPLOYEE : groups
    EMPLOYEE ||--o{ EMPLOYEE_DESTINATION : has
    DESTINATION ||--o{ EMPLOYEE_DESTINATION : assigned
    PBX_CONNECTOR_CONFIGURATION ||--o{ DESTINATION : routes
    DESTINATION o|--o{ DESTINATION : fallback
    TENANT ||--o{ CALL_SESSION : owns
    CALL_SESSION ||--o{ CALL_EVENT : records
```

Le password dei connector sono cifrate a riposo e non sono mai serializzate dalle API. I route token sono conservati in Redis tramite digest, con TTL e consumo atomico; PostgreSQL conserva solo i riferimenti/audit necessari, non il valore utilizzabile.

## Contratto `PBXConnector`

Il nucleo dipende da un'interfaccia, non da 3CX:

```ts
interface PBXConnector {
  dial(
    destination: AuthorizedDestination,
    caller: CallerIdentity,
    context: CallContext,
  ): Promise<CallLeg>;
  hangup(callLeg: CallLeg): Promise<void>;
  bridge(source: CallLeg, destination: CallLeg): Promise<void>;
  getCallStatus(callLeg: CallLeg): Promise<CallStatus>;
  transfer(callLeg: CallLeg, destination: AuthorizedDestination): Promise<void>;
  healthCheck(): Promise<ConnectorHealth>;
  normalizeDestination(destination: Destination): AuthorizedDestination;
  mapFailureReason(rawFailure: unknown): FailureReason;
  supports(feature: ConnectorFeature): boolean;
}
```

`AuthorizedDestination` può essere costruita soltanto dal repository interno dopo validazione del route token. `GenericSipConnector` e `ThreeCxSipConnector` (alias export `ThreeCXSipConnector`) applicano policy sopra un `SipCallControl` iniettato: preparano e validano operazioni, mentre FreeSWITCH/media layer deve eseguirle. Questo non equivale a un SIP stack Node.js autonomo.

`AsteriskConnector`, `FreePBXConnector`, `PublicDIDConnector` e `ProprietaryApiConnector` sono placeholder espliciti: ogni operazione, inclusi health e feature check, solleva `ConnectorNotImplementedError`. Non esiste un fallback silenzioso che sembri funzionare.

## Namespace di routing PBX

Il token punta a una `Destination`, per esempio interno `203`. Il connector trasforma l'oggetto autorizzato nel namespace tecnico, per esempio:

```text
extension 203  -> Request-URI sip:880203@pbx.example.internal
queue 600      -> Request-URI sip:880600@pbx.example.internal
```

3CX rimuove `880` con inbound rule o con regole esplicite. Il modello non vede né `203` né `880203`. La trasformazione è configurazione del connector e deve rifiutare caratteri diversi dal formato ammesso.

## Route token

Il token è un bearer capability ristretto, non un contenitore di dial string:

```mermaid
sequenceDiagram
    participant EL as ElevenLabs
    participant API as Routing API
    participant R as Redis
    participant FS as Gateway/Worker

    EL->>API: resolve(call_id, tenant_id, nome/reparto)
    API->>API: valida sessione + directory + destinazione
    API->>R: SET digest -> claims NX EX ttl
    API-->>EL: route_token opaco + expires_in_seconds
    EL->>FS: REFER handoff fisso + X-Route-Token
    FS->>API: validate(token, call_id, correlation_id)
    API->>R: consumo atomico se claims coincidono
    R-->>API: claims oppure rifiuto
    API-->>FS: destinazione tecnica (solo rete interna)
```

Proprietà richieste:

- almeno 256 bit casuali da CSPRNG, codifica URL-safe;
- solo digest del token in storage/log;
- TTL breve (default documentale 60 secondi, configurabile);
- binding a tenant, call, destination e connector;
- transizione atomica `unused → used`, quindi due consumi concorrenti non possono riuscire entrambi;
- risposta indistinguibile per token inesistente, alterato o già consumato dove opportuno;
- il token non è mai letto ad alta voce, salvato in trascrizioni o restituito da API amministrative.

## Stato della chiamata

Stati canonici:

```text
RECEIVED → AI_DIALING → AI_RINGING → AI_CONNECTED
         → DESTINATION_RESOLVING → DESTINATION_RESOLVED
         → TRANSFER_REQUESTED → PBX_DIALING → PBX_RINGING
         → PBX_ANSWERED → BRIDGING → BRIDGED → COMPLETED
```

Da una failure dial si può entrare in `FALLBACK_DIALING`. Prima del bridge il riaggancio del chiamante porta a `CANCELLED` e cleanup delle gambe; dopo `BRIDGED` un normale riaggancio porta a `COMPLETED`. Errori terminali portano a `FAILED`. Le transizioni sono validate, idempotenti per event ID e persistite come `CallEvent`; un evento duplicato non deve ripetere un dial o consumare un secondo token. Il dettaglio è in [call-flows.md](call-flows.md).

## Fallback

Il fallback è un grafo diretto per tenant, validato in scrittura:

```text
interno → coda reparto → operatore → voicemail
```

Ogni passo applica timeout e cause abilitate (`busy`, `no_answer`, `rejected`, `pbx_unavailable`). Prima del dial vengono controllati tenant, destinazione attiva, connector e numero massimo di hop. Cicli e riferimenti cross-tenant sono rifiutati; la catena termina con `FAILED` o una risposta controllata, mai con ricorsione illimitata.

## Disponibilità e consistenza

- PostgreSQL è la fonte di verità per directory e configurazione.
- Redis è necessario alla readiness perché senza consumo atomico il gateway non può autorizzare un handoff in sicurezza.
- Un errore dopo il consumo del token non rende il token riutilizzabile. Il retry telefonico avviene sulla stessa orchestrazione interna, non con un secondo REFER.
- Gli eventi SIP sono almeno-once: handler e transizioni devono essere idempotenti.
- `GET /health` misura il processo; `GET /ready` include PostgreSQL, Redis, worker/media server, presenza di connector attivi nel DB e health del gateway FreeSWITCH predefinito. Il probing individuale di ogni gateway tenant è un'estensione di produzione, non un controllo già presente nel Compose.

## Osservabilità

Log JSON e metriche usano `correlation_id`, `call_id`, `tenant_id`, componente, evento e durata. Sono vietati password, chiavi, token completi, SDP completo in produzione, audio e PII non necessaria. `/metrics` è esposto dall'API per Prometheus e va protetto dalla rete di osservabilità.

Sono implementate metriche per chiamate/esiti e concorrenza, durata, latenza directory, validazione token (incluso replay), trasferimenti, cause PBX aggregate ed errori ElevenLabs, oltre alle metriche runtime. Contatori token emessi, errori per singolo connector, disconnect ESL e timeout RTP sono target di osservabilità produzione. Label come numero chiamante, call ID o employee ID non devono essere usate perché ad alta cardinalità e personali.

## Limiti noti

- Il dialplan locale provisiona un solo mapping DID → `azienda-demo`; il backend e lo schema sono multi-tenant, ma un deployment con più tenant deve generare/provisionare mapping SIP attendibili per ogni trunk/DID invece di accettare `tenant_id` libero.
- La configurazione locale non prova interoperabilità, certificati, header policy o licenza di un 3CX reale.
- Il REFER con header dinamico dipende dalla funzione SIP REFER e dal piano/versione ElevenLabs; va eseguito il collaudo descritto in [elevenlabs-setup.md](elevenlabs-setup.md).
- Il gateway applicativo non è un SBC carrier-grade completo: in produzione si raccomanda un SBC/firewall SIP davanti a FreeSWITCH quando richiesto dal threat model o dal carrier.
- Alta disponibilità, failover geografico e media anchoring multi-node richiedono progettazione infrastrutturale ulteriore; Docker Compose è un ambiente di sviluppo, non una topologia HA.

## Decisioni da non violare

1. Nessuna dial string proveniente da ElevenLabs.
2. Nessun interno o host PBX nella risposta pubblica.
3. Nessun bridge prima del consumo atomico del token.
4. Nessun accesso esterno a ESL, database o Redis.
5. Nessun connector scelto fuori dallo scope tenant.
6. Nessuna pretesa di compatibilità reale senza test end-to-end con account, PBX, carrier e rete target.

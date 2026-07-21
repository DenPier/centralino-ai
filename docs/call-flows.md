# Flussi di chiamata

Questa guida descrive i flussi logici del gateway. I nomi dei comandi ESL e i dettagli del dialplan possono variare con la configurazione FreeSWITCH; le invarianti di sicurezza e di stato non cambiano.

## Attori e identificatori

| Attore        | Ruolo                                                   |
| ------------- | ------------------------------------------------------- |
| Carrier       | consegna il DID pubblico al gateway                     |
| FreeSWITCH    | B2BUA: termina signaling e media di ogni gamba          |
| Worker        | orchestra eventi, dial, fallback e cleanup tramite ESL  |
| API           | directory, route token, handoff e persistenza           |
| ElevenLabs    | conversazione e selezione semantica tramite tool        |
| PBX connector | traduce una destinazione autorizzata nel trunk corretto |
| 3CX/mock PBX  | termina la gamba aziendale e chiama interno/coda/gruppo |

`call_id` è l'ID applicativo stabile. I `Call-ID` SIP delle gambe carrier, ElevenLabs e PBX sono intenzionalmente diversi perché FreeSWITCH opera come B2BUA. `correlation_id` collega log, HTTP ed eventi. Il tenant è risolto dal gateway prima di contattare ElevenLabs.

## 1. Chiamata riuscita

```mermaid
sequenceDiagram
    autonumber
    participant C as Chiamante
    participant O as Carrier
    participant FS as FreeSWITCH
    participant W as Worker
    participant API as API
    participant EL as ElevenLabs
    participant PBX as PBX

    C->>O: chiamata al DID pubblico
    O->>FS: INVITE DID, Caller ID, SDP
    FS->>W: CHANNEL_CREATE / incoming
    W->>API: calls/events: incoming
    API->>API: tenant da trunk + called number
    FS-->>O: 100 Trying / 180 o 183
    W->>FS: originate gamba AI con X-* sanitizzati
    FS->>EL: INVITE identificatore@trunk AI
    EL-->>FS: 200 OK + SDP
    FS->>EL: ACK
    FS->>FS: bridge carrier ↔ AI
    W->>API: ai_connected
    EL->>C: chiede persona o reparto
    EL->>API: POST resolve-destination
    API->>API: scope call/tenant + matching deterministico
    API-->>EL: status=resolved + route_token opaco
    EL->>C: conferma destinazione
    EL->>FS: REFER a handoff fisso + X-Route-Token
    FS-->>EL: 202 Accepted (solo dopo controlli minimi)
    FS->>W: CUSTOM watched-header pre-transfer
    W->>W: valida correlazione + cache TTL 10 s
    FS->>W: caller park con marker watched_header
    W->>W: consume-once della cache
    W->>API: POST internal/handoff/validate
    API-->>W: destinazione tecnica + connector + policy
    W->>FS: hold gamba chiamante; originate PBX
    FS->>PBX: INVITE namespace tecnico + Caller ID policy
    PBX-->>FS: 180 Ringing
    W->>API: pbx_ringing
    PBX-->>FS: 200 OK
    FS->>PBX: ACK
    W->>FS: bridge chiamante ↔ PBX
    W->>API: answered, bridged
    FS->>EL: BYE gamba AI
    EL-->>FS: 200 OK
    C->>FS: BYE (o PBX->>FS: BYE)
    FS->>PBX: BYE
    W->>API: completed
```

Dettagli importanti:

- FreeSWITCH non inoltra il REFER ciecamente. Nel percorso primario il `Refer-To` mantiene alias `handoff` e dominio locale ammessi, senza parametri; il token viaggia nel solo `X-Route-Token` osservato prima del transfer.
- Sofia non copia l'header custom sul caller channel, ma il watcher produce un evento ESL correlato; il park è accettato soltanto se consuma quella osservazione ancora valida.
- Il `202 Accepted` al REFER indica accettazione della richiesta SIP, non che il dipendente abbia risposto. La semantica precisa delle NOTIFY al referer va collaudata con ElevenLabs (**richiede ambiente esterno**).
- Il token è consumato atomicamente prima del primo INVITE verso il PBX.
- La gamba chiamante resta ancorata al gateway. La gamba AI è chiusa soltanto quando la nuova gamba è pronta per il bridge, salvo strategia esplicitamente configurata.
- Se il chiamante riaggancia in qualunque punto, il dial PBX e la gamba AI vengono cancellati immediatamente.

## 2. Risoluzione directory

```mermaid
flowchart TD
    A[Il chiamante indica nome/reparto] --> B[resolve-destination]
    B --> C{Esito}
    C -->|resolved| D[Conferma display_name]
    D --> E[REFER solo con token valido]
    C -->|ambiguous| F[Legge solo nomi/reparti utili]
    F --> G[Chiede chiarimento]
    G --> H[resolve-by-id con person_id astratto]
    H --> I{resolved?}
    I -->|sì| D
    I -->|no| J[Nuovo chiarimento o operatore]
    C -->|not_found| K[Chiede riformulazione/reparto]
    K --> L{Secondo tentativo utile?}
    L -->|sì| B
    L -->|no| M[Propone operatore/reparto generale]
```

Il matching normalizza Unicode, accenti e maiuscole, usa alias e reparto e applica una soglia configurata. Non viene scelto il primo risultato quando la confidenza è insufficiente. Dipendenti/destinazioni inattivi e risultati di altri tenant sono esclusi prima dello scoring.

### Esito `resolved`

L'API restituisce `display_name`, token e TTL; non restituisce interno, dial string, connector o PBX. L'agente conferma verbalmente il nome/reparto, mai il token.

### Esito `ambiguous`

L'API restituisce ID astratti, display name e reparto. L'agente chiede un dettaglio discriminante e usa `/resolve-by-id`. Un ID ambiguo non è una destinazione tecnica e deve essere rivalidato rispetto a call e tenant.

### Esito `not_found`

L'agente può chiedere una sola riformulazione utile o un reparto. Poi propone l'operatore/fallback configurato. Anche il fallback deve essere risolto dal backend e autorizzato da token; l'agente non compone `900` direttamente.

## 3. REFER e handoff

Il test packet-level locale sulla build pinned FreeSWITCH 1.10.12 conferma che `X-Route-Token` non viene copiato da Sofia sul caller channel trasferito. Il percorso header-only è comunque implementato: la gamba verso ElevenLabs nasce con `sip_watch_headers=X-Route-Token`, quindi Sofia emette `CUSTOM sofia::notify_watched_header` prima del transfer. Il worker valida l'evento, conserva per pochi secondi la correlazione token/gambe e la consuma quando il caller entra nel park autorizzato.

Esempio concettuale, non un template da inviare senza adattare dialog, route set e transport:

```sip
REFER sip:gateway.example.com SIP/2.0
Refer-To: <sip:handoff@gateway.example.com>
X-Route-Token: <43-char-base64url-token>
X-Conversation-ID: <provider-value>
```

Il gateway prova localmente questo flusso con `REFER_TOKEN_CARRIER=header ./tests/sipp/run-local-refer-lab.sh`. È invece una verifica che **richiede ambiente esterno** accertare che il reale account/release ElevenLabs emetta un solo header dinamico, integro e nel dialog previsto; il laboratorio FreeSWITCH/SIPp non certifica il provider.

Validazioni in ordine:

1. la richiesta arriva sulla gamba ElevenLabs autenticata/allowlisted e sul dialog atteso;
2. l'evento è esattamente `CUSTOM sofia::notify_watched_header`, riguarda `X-Route-Token`, rappresenta un metodo REFER outbound e indica il gateway ElevenLabs e il transfer context configurati;
3. il token corrisponde esattamente a `[A-Za-z0-9_-]{43}`, senza CR/LF/NUL, e il messaggio SIP rispetta i limiti;
4. UUID della gamba AI e dell'A-leg sono validi, distinti e coerenti con other-leg/originator; `call_id`, `correlation_id` e tenant sono quelli propagati dal gateway;
5. il worker registra l'osservazione in una cache locale limitata, con TTL predefinito di 10 secondi; duplicati identici sono innocui, un conflitto elimina l'entry;
6. il caller può entrare nel percorso watched soltanto verso `handoff`, senza parametri URI e con `allow_watched_handoff=true`, `handoff_requested=true`, `handoff_token_source=watched_header` e `transfer_source_uuid` coerente;
7. il park consuma l'entry una sola volta e ricontrolla source UUID, call, correlation e tenant; assenza, mismatch, replay o scadenza producono `CALL_REJECTED` e nessun dial PBX;
8. il worker invia il token recuperato e i binding all'API interna autenticata; Redis consuma la capability applicativa solo se non scaduta/non usata e le claims coincidono;
9. l'API restituisce i dati tecnici esclusivamente al worker; il connector normalizza la destinazione e origina la gamba PBX.

Il parametro URI rimane un fallback di compatibilità locale, non il percorso primario:

```sip
Refer-To: <sip:handoff@gateway.example.com;x-route-token=<43-char-base64url-token>>
```

In questo caso il dialplan accetta soltanto `^x-route-token=([A-Za-z0-9_-]{43})$` da `sip_h_X-FS-Refer-Params`; altri parametri, ordini o lunghezze sono rifiutati. La capacità di ElevenLabs di interpolare/preservare il parametro, o la trasformazione equivalente di un SBC, deve essere provata separatamente in staging. Il laboratorio duale si esegue con `REFER_TOKEN_CARRIER=dual ./tests/sipp/run-local-refer-lab.sh`.

Un `X-Conversation-ID` aiuta la correlazione ma non sostituisce il binding a call/tenant. Il token trasporta soltanto una capability opaca e non entra mai nella dial string. `From`, `P-Asserted-Identity`, `Remote-Party-ID`, `Refer-To` e custom header non sono fonti attendibili se arrivano da un peer non autorizzato.

## 4. Busy con fallback

```mermaid
sequenceDiagram
    participant W as Worker
    participant FS as FreeSWITCH
    participant PBX as PBX
    participant API as API

    W->>FS: originate interno autorizzato
    FS->>PBX: INVITE 880202
    PBX-->>FS: 486 Busy Here
    FS->>W: hangup cause USER_BUSY
    W->>API: event busy
    W->>W: mapFailureReason(BUSY)
    W->>W: visita fallback, controlla ciclo/hop/tenant
    W->>API: event fallback_dialing
    W->>FS: originate coda commerciale
    FS->>PBX: INVITE 880700
    PBX-->>FS: 180 Ringing
    PBX-->>FS: 200 OK
    W->>FS: bridge chiamante ↔ coda
    W->>API: answered, bridged
```

Il fallback è interno all'orchestrazione già autorizzata: non riusa né rigenera il route token e non chiede al modello una nuova dial string. La policy della destinazione decide se `busy` abilita quel passaggio.

## 5. No answer

Il timeout parte dal momento coerente scelto dal connector (normalmente dopo il primo provisional response utile, con un limite totale anche sull'assenza di risposta SIP). Alla scadenza:

1. FreeSWITCH invia `CANCEL` se l'INVITE è ancora pendente;
2. attende la risposta finale alla transazione e chiude risorse RTP;
3. il worker registra `no_answer` una sola volta;
4. visita il fallback successivo se la policy lo consente;
5. se la catena è esaurita, riproduce un messaggio controllato o chiude con `FAILED`.

Early media `183` non equivale a risposta. Un `200 OK` tardivo dopo CANCEL è gestito come race SIP: ACK seguito da BYE, senza doppio bridge.

## 6. Rejected e PBX unavailable

La mappatura normalizzata non si basa soltanto sul codice:

| Risposta/cause tipica           | Failure normalizzata                  | Azione usuale                               |
| ------------------------------- | ------------------------------------- | ------------------------------------------- |
| `486`                           | `BUSY`                                | fallback di reparto                         |
| `480` o timeout di risposta     | `NO_ANSWER`/`TEMPORARILY_UNAVAILABLE` | fallback configurato                        |
| `603`, `403` della destinazione | `REJECTED`                            | operatore o termina                         |
| `408`                           | `TIMEOUT`                             | retry controllato o fallback                |
| `500`, `502`, `503`             | `PBX_UNAVAILABLE`                     | fallback su connector alternativo/messaggio |
| DNS/TCP/TLS failure             | `CONNECTOR_UNAVAILABLE`               | niente retry illimitati                     |

`401`/`407` possono essere parte del challenge Digest normale; diventano errore di autenticazione solo se il retry autenticato fallisce. La policy effettiva è configurazione per connector/destinazione.

## 7. Token non valido o replay

```mermaid
sequenceDiagram
    participant EL as ElevenLabs/peer
    participant FS as Gateway
    participant W as Worker
    participant API as API
    participant R as Redis

    EL->>FS: REFER + token alterato/scaduto/usato
    FS->>W: transfer request
    W->>API: validate + auth interna
    API->>R: consume-if-valid
    R-->>API: miss / expired / used / claims mismatch
    API-->>W: 401 invalid/mismatch, 409 used/state, 410 expired; nessun dial target
    W->>FS: rifiuta/termina transfer
    Note over W,API: metrica API + log con fingerprint abbreviato, nessun CallEvent o token completo
```

Nessun fallback tecnico viene composto se il token è invalido: sarebbe un bypass dell'autorizzazione. Una UX opzionale può lasciare la gamba AI attiva affinché comunichi un errore generico, ma non deve rivelare la causa precisa.

## 8. Riaggancio del chiamante durante il trasferimento

```mermaid
sequenceDiagram
    participant C as Chiamante
    participant FS as FreeSWITCH
    participant W as Worker
    participant EL as ElevenLabs
    participant PBX as PBX
    participant API as API

    FS->>PBX: INVITE
    PBX-->>FS: 180 Ringing
    C->>FS: BYE/CANCEL gamba origine
    FS->>W: caller_hangup
    par cleanup PBX
        FS->>PBX: CANCEL o BYE
    and cleanup AI
        FS->>EL: BYE
    end
    W->>API: caller_hangup, cancelled
```

Il cleanup è idempotente. Un evento answer contemporaneo non può ricreare il bridge dopo `CANCELLED`; eventuale 200 tardivo riceve ACK/BYE.

## 9. Chiusura della chiamata

Il primo hangup valido avvia una sola procedura di teardown:

- propaga BYE/CANCEL alle gambe ancora vive;
- interrompe playback/hold e rilascia RTP;
- annulla timer e originate pendenti;
- registra chi ha chiuso e la cause normalizzata;
- imposta `ended_at` e stato terminale;
- elimina stato effimero non necessario mantenendo l'audit previsto dalla retention.

Non assumere un ordine fisso tra evento ESL, risposta SIP e persistenza. Ogni handler confronta versione/stato corrente.

## Macchina a stati

```mermaid
stateDiagram-v2
    [*] --> RECEIVED
    RECEIVED --> AI_DIALING
    RECEIVED --> FAILED
    AI_DIALING --> AI_RINGING
    AI_DIALING --> AI_CONNECTED
    AI_DIALING --> FAILED
    AI_RINGING --> AI_CONNECTED
    AI_RINGING --> FAILED
    AI_CONNECTED --> DESTINATION_RESOLVING
    AI_CONNECTED --> TRANSFER_REQUESTED
    AI_CONNECTED --> COMPLETED
    DESTINATION_RESOLVING --> DESTINATION_RESOLVED
    DESTINATION_RESOLVING --> AI_CONNECTED: ambiguous/not_found
    DESTINATION_RESOLVED --> TRANSFER_REQUESTED
    DESTINATION_RESOLVED --> DESTINATION_RESOLVING: nuova richiesta
    DESTINATION_RESOLVED --> AI_CONNECTED: annulla selezione
    TRANSFER_REQUESTED --> PBX_DIALING: token consumato
    TRANSFER_REQUESTED --> FALLBACK_DIALING
    TRANSFER_REQUESTED --> FAILED: handoff rifiutato
    PBX_DIALING --> PBX_RINGING
    PBX_DIALING --> PBX_ANSWERED
    PBX_DIALING --> FALLBACK_DIALING
    PBX_RINGING --> PBX_ANSWERED
    PBX_RINGING --> FALLBACK_DIALING
    PBX_ANSWERED --> BRIDGING
    PBX_ANSWERED --> FALLBACK_DIALING
    BRIDGING --> BRIDGED
    BRIDGING --> FALLBACK_DIALING
    BRIDGING --> FAILED
    FALLBACK_DIALING --> PBX_DIALING
    FALLBACK_DIALING --> PBX_RINGING
    FALLBACK_DIALING --> PBX_ANSWERED
    FALLBACK_DIALING --> FAILED
    RECEIVED --> CANCELLED
    AI_DIALING --> CANCELLED
    AI_RINGING --> CANCELLED
    AI_CONNECTED --> CANCELLED
    DESTINATION_RESOLVING --> CANCELLED
    DESTINATION_RESOLVED --> CANCELLED
    TRANSFER_REQUESTED --> CANCELLED
    PBX_DIALING --> CANCELLED
    PBX_RINGING --> CANCELLED
    PBX_ANSWERED --> CANCELLED
    BRIDGING --> CANCELLED
    FALLBACK_DIALING --> CANCELLED
    BRIDGED --> COMPLETED: caller/destination hangup normale
    BRIDGED --> FAILED
    COMPLETED --> [*]
    FAILED --> [*]
    CANCELLED --> [*]
```

La tabella effettiva delle transizioni ammesse è:

| Da                                 | A                                                                                    |
| ---------------------------------- | ------------------------------------------------------------------------------------ |
| `RECEIVED`                         | `AI_DIALING`, `FAILED`, `CANCELLED`                                                  |
| `AI_DIALING`                       | `AI_RINGING`, `AI_CONNECTED`, `FAILED`, `CANCELLED`                                  |
| `AI_RINGING`                       | `AI_CONNECTED`, `FAILED`, `CANCELLED`                                                |
| `AI_CONNECTED`                     | `DESTINATION_RESOLVING`, `TRANSFER_REQUESTED`, `COMPLETED`, `FAILED`, `CANCELLED`    |
| `DESTINATION_RESOLVING`            | `DESTINATION_RESOLVED`, `AI_CONNECTED`, `FAILED`, `CANCELLED`                        |
| `DESTINATION_RESOLVED`             | `TRANSFER_REQUESTED`, `DESTINATION_RESOLVING`, `AI_CONNECTED`, `FAILED`, `CANCELLED` |
| `TRANSFER_REQUESTED`               | `PBX_DIALING`, `FALLBACK_DIALING`, `FAILED`, `CANCELLED`                             |
| `PBX_DIALING`                      | `PBX_RINGING`, `PBX_ANSWERED`, `FALLBACK_DIALING`, `FAILED`, `CANCELLED`             |
| `PBX_RINGING`                      | `PBX_ANSWERED`, `FALLBACK_DIALING`, `FAILED`, `CANCELLED`                            |
| `PBX_ANSWERED`                     | `BRIDGING`, `FALLBACK_DIALING`, `FAILED`, `CANCELLED`                                |
| `BRIDGING`                         | `BRIDGED`, `FALLBACK_DIALING`, `FAILED`, `CANCELLED`                                 |
| `BRIDGED`                          | `COMPLETED`, `FAILED`, `CANCELLED`                                                   |
| `FALLBACK_DIALING`                 | `PBX_DIALING`, `PBX_RINGING`, `PBX_ANSWERED`, `FAILED`, `CANCELLED`                  |
| `COMPLETED`, `FAILED`, `CANCELLED` | nessuna transizione verso altro stato                                                |

Una transizione verso lo stesso stato è sempre un no-op idempotente. Eventi impossibili sono rifiutati senza mutare lo stato; l'API corrente restituisce `409`. Non si torna da uno stato terminale a uno attivo.

## Ordine degli eventi API

Il media server/worker può inviare:

```text
incoming → ai_dialing → ai_ringing → ai_connected → resolving → resolved
→ transfer_requested → pbx_dialing → pbx_ringing → answered
→ bridging → bridged → completed
```

Varianti: `fallback_dialing`, `busy`, `no_answer`, `rejected`, `failed`, `caller_hangup`, `destination_hangup`. Ogni evento include `call_id` e `source`, con tenant/correlation e identità richieste dal tipo di evento; `idempotency_key` è fortemente raccomandata. Il timestamp autorevole è assegnato dal database nella release corrente. L'API non accetta dal payload una destinazione tecnica da comporre.

## Test locali e test esterni

Con il mock PBX si possono provare answer, busy, no-answer, reject e delay, oltre a stato/fallback. Questi sono test del contratto locale. Devono essere ripetuti in staging con:

- un DID e un trunk carrier reali;
- l'account/piano ElevenLabs target e SIP REFER header-only; se adottato, anche il fallback con parametro URI;
- il 3CX nella versione/licenza target;
- NAT, firewall, certificati e codec uguali alla produzione;
- almeno un test di hangup/race e uno di carico concorrente.

Consultare [elevenlabs-setup.md](elevenlabs-setup.md), [3cx-setup.md](3cx-setup.md) e [troubleshooting.md](troubleshooting.md).

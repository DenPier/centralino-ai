# Configurazione 3CX

## Ambito e supporto

3CX è un adapter PBX, non il centro dell'architettura. Il gateway chiama 3CX tramite un normale trunk SIP:

```text
FreeSWITCH → trunk SIP dedicato → 3CX → DID tecnico → interno/coda/gruppo
```

La guida è **richiede ambiente esterno**. Il repository e il mock PBX non certificano una versione, licenza, template trunk, modalità hosted o rete 3CX. I nomi dei menu fanno riferimento alla documentazione V20 disponibile il 13 luglio 2026 e possono cambiare:

- [Configurare un SIP trunk](https://www.3cx.com/docs/manual/sip-trunks/)
- [Identificazione e routing delle chiamate entranti](https://www.3cx.com/docs/sip-trunk-inbound-calls/)
- [Registrazione/autenticazione](https://www.3cx.com/docs/sip-trunk-registration-authentication/)
- [TLS e SRTP sui trunk](https://www.3cx.com/docs/sip-trunk-tls-srtp/)
- [Opzioni e chiamate simultanee](https://www.3cx.com/docs/sip-trunk-options/)

Un trunk generico/non supportato può non ricevere supporto dal vendor. Coinvolgere il partner 3CX e verificare la compatibilità della release target. Non è necessaria la Call Control API e non sono obbligatori script 3CX.

## Prerequisiti e worksheet

Compilare prima di cambiare 3CX:

| Voce                          | Esempio                                    | Valore reale |
| ----------------------------- | ------------------------------------------ | ------------ |
| FQDN/IP gateway visto da 3CX  | `voice-gw.internal.example` / `10.20.0.10` |              |
| FQDN/IP 3CX visto dal gateway | `pbx.internal.example` / `10.20.0.20`      |              |
| porta/transport               | `5060/TCP` o `5061/TLS`                    |              |
| auth                          | IP allowlist o Digest                      |              |
| namespace tecnico             | prefisso `880`                             |              |
| codec                         | PCMA, poi PCMU                             |              |
| DTMF                          | RFC2833/RFC4733                            |              |
| SRTP                          | disabled/optional/required                 |              |
| canali contemporanei          | valore calcolato                           |              |
| Caller ID source              | PAI o From                                 |              |
| RTP range 3CX                 | dalla configurazione 3CX                   |              |

Fare backup di 3CX e della configurazione gateway. Usare staging o una finestra di change. Verificare firewall 3CX prima del collaudo.

## 1. Creare il trunk gateway → 3CX

Nel pannello amministrativo 3CX, normalmente **Admin → Voice & Chat → Add trunk**:

1. scegliere il template generico compatibile con l'installazione e dare un nome univoco, per esempio `AI-VOICE-GATEWAY`;
2. configurare un main trunk number tecnico non pubblico e non sovrapposto ad altri trunk;
3. scegliere una default route sicura per DID sconosciuti (operatore controllato o destinazione che non effettua reinoltri); non usare una route che torna al gateway;
4. impostare host/porta e modalità di autenticazione concordati;
5. impostare **Number of simultaneous calls** sul valore dimensionato;
6. configurare Source Identification in modo che solo il gateway corrisponda al trunk;
7. aggiungere i DID tecnici della modalità scelta;
8. salvare e controllare stato/event log. Un trunk IP-based può risultare non registrato anche se raggiungibile: usare OPTIONS e chiamate di prova, non soltanto un indicatore verde.

Sul connector del gateway:

```text
type: 3cx
sip_host: pbx.internal.example
sip_port: 5060 o 5061
transport: tcp/tls/udp
dial_prefix: 880
codec_preferences: PCMA,PCMU
timeout_seconds: 20-30
```

Il connector accetta solo destinazioni autorizzate provenienti dall'handoff. La classe `ThreeCxSipConnector` prepara operazioni verso un transport SIP iniettato; non è, da sola, una prova che Node.js abbia originato una chiamata. FreeSWITCH esegue signaling/media.

Nel package connector, `technicalPrefix: "880"` con `technicalPrefixMode: "prepend"` trasforma `203` in `880203`. La modalità `strip` rimuove il prefisso da un valore già tecnico e fallisce chiusa se il prefisso non è presente. Non combinare questi campi con un secondo `dialPrefix`/`stripPrefix`; a livello database/API gli equivalenti operativi sono `dial_prefix` e `strip_prefix`.

## 2. Autenticazione

### Opzione A: IP-based peering

Adatta a rete privata/VPN con IP statici:

- in 3CX selezionare la modalità IP-based prevista dal template;
- Source Identification deve richiedere l'IP (e, se disponibile, porta/host) del gateway;
- preferire identificazione “strict” quando più trunk possono corrispondere;
- firewall 3CX ammette SIP solo dall'IP gateway;
- firewall gateway ammette risposte SIP e RTP solo dagli indirizzi 3CX previsti;
- non fidarsi del solo `From` per identificare il peer.

L'IP-based peering senza rete privata/TLS espone signaling e metadati: non è sufficiente su Internet aperta.

### Opzione B: Digest/registration-based

- creare credenziali uniche solo per questo trunk;
- minimo 128 bit di entropia nella password, conservata nel secret manager;
- impostare Auth ID/realm esattamente come richiesto dal template;
- verificare il normale ciclo `401/407 → retry con Authorization`;
- ruotare la password e controllare che il vecchio secret non funzioni;
- non riusare credenziali carrier o ElevenLabs.

3CX non consente alcune combinazioni/duplicazioni di Auth ID e i dettagli dipendono dal template. Non indebolire Source Identification per far registrare il trunk.

## 3. Transport, TLS e SRTP

### UDP/TCP

TCP evita frammentazione di INVITE grandi ed è preferibile a UDP quando TLS non è ancora pronto. Se si usa UDP, limitare MTU/header e rate, mantenere NAT binding e non abilitare porte da sorgenti arbitrarie. Disabilitare SIP ALG sul firewall.

### TLS

Usare TLS 1.2+ con FQDN e certificato pubblico/CA aziendale fidato dalle due parti. Il certificato deve avere SAN corrispondente al nome usato, catena completa e orario sincronizzato.

**Caveat 3CX:** la documentazione ufficiale corrente descrive limiti per TLS trunk, fra cui provider authentication-based, FQDN esatto e 3CX nel ruolo UAC per gli handshake supportati; mTLS non è indicato come supportato in quel flusso. Un gateway che inizia un INVITE verso 3CX rende 3CX UAS, quindi non assumere che il generico TLS provider template supporti questa direzione. Verificarlo con partner/versione target. Se non è supportato, usare rete privata/VPN o un SBC compatibile davanti a 3CX; non dichiarare TLS attivo soltanto perché la porta `5061` ascolta.

### SRTP

Allineare i profili su entrambe le estremità:

- `disabled` solo per laboratorio/rete privata controllata;
- `enabled/optional` durante interoperabilità;
- `enforced/required` dopo test di offer/answer, re-INVITE, hold e fallback.

SRTP cifra media, non signaling; va abbinato a TLS o rete privata. Verificare suite crypto offerte, keying SDES previsto dal trunk e assenza di downgrade. Se 3CX o template non supportano la combinazione, terminare TLS/SRTP su un SBC approvato.

## 4. Codec, DTMF e media

Ordine iniziale:

1. PCMA/G.711 A-law;
2. PCMU/G.711 μ-law;
3. G.722 opzionale soltanto se entrambi i trunk e 3CX lo negoziano correttamente.

Limitare il codec set riduce SDP e transcoding. Il tratto ElevenLabs e il tratto 3CX sono dialoghi separati: FreeSWITCH può transcodificare, ma ogni transcoding aumenta CPU e latenza. Per l'Italia PCMA è normalmente la prima prova, senza assumere che il trunk reale lo imponga.

Impostare DTMF RFC2833/RFC4733 (`telephone-event`), con payload negoziato via SDP. Evitare in-band salvo necessità verificata. Testare coda/IVR con cifre, `*` e `#`.

Per RTP:

- pubblicare/allowlistare i range esatti 3CX e gateway;
- configurare IP pubblico/advertised address corretti su ciascun NAT;
- usare symmetric RTP/comedia solo dove necessario e da peer attendibile;
- non sovrapporre range gateway e mock/altre istanze;
- controllare che SDP `c=` e `m=audio` siano raggiungibili dalla controparte;
- mantenere media ancorata a FreeSWITCH per non perdere controllo del bridge.

## 5. Namespace tecnico e DID

Il gateway usa un namespace non ambiguo:

```text
880203 → interno 203
880600 → coda Amministrazione 600
880700 → gruppo/coda Commerciale 700
880900 → operatore generale 900
880999 → voicemail 999
```

Questi valori sono configurazione amministrativa. ElevenLabs non li vede e non può sceglierli.

### Modalità A — un DID tecnico per destinazione (raccomandata per MVP)

È la modalità più semplice e non richiede script:

1. nella lista DID del trunk aggiungere `880203`, `880600`, `880700`, `880900`, `880999` con formato esattamente uguale al `CalledNum` estratto da 3CX;
2. assegnare `880203` all'utente/extension `203`;
3. assegnare `880600` alla coda Amministrazione `600`;
4. assegnare `880700` alla coda/ring group Commerciale `700`;
5. assegnare `880900` all'operatore e `880999` alla voicemail;
6. controllare nel report inbound rules che non esistano collisioni con altri trunk.

Il mapping è una inbound rule/assegnazione esatta: il prefisso non viene “composto” verso l'utente, serve a scegliere la destinazione. La documentazione 3CX segnala che il match DID è esatto; `880203`, `+880203` e `203` non sono equivalenti.

Per molte destinazioni, automatizzare la gestione tramite funzioni/import ufficiali della versione target, non con modifica diretta del database 3CX.

### Modalità B — rimozione centralizzata del prefisso

Obiettivo concettuale:

```text
CalledNum ^880([0-9]{3,6})$ → destinazione interna $1
```

Usarla soltanto se la versione/licenza 3CX offre una regola di trasformazione inbound o un call processing script supportato e il partner approva il flusso. Requisiti:

- pattern ancorato e lunghezze limitate; mai `.*` verso una destinazione componibile;
- risultato ammesso solo se esiste tra interni/code/gruppi autorizzati;
- chiamate solo dal trunk gateway autenticato;
- nessuna possibilità di produrre numeri pubblici, codici servizio o emergenza;
- fallback locale controllato se l'oggetto non esiste;
- test automatici/regressione ad ogni upgrade 3CX.

Questo repository non fornisce uno script 3CX che finge di essere portabile. Se la trasformazione inbound non è supportata, usare Modalità A oppure impostare il connector gateway senza prefisso e inviare DID tecnici esatti approvati. Non modificare template/vendor file in modo non supportato.

## 6. Inbound parameters: Request-URI, To e Caller ID

3CX prima associa l'INVITE a un trunk, poi estrae `CalledNum`, `CallerNum` e `CallerName`. Configurare il template/parametri del trunk in modo esplicito:

| Variabile 3CX      | Sorgente consigliata                               | Nota                                          |
| ------------------ | -------------------------------------------------- | --------------------------------------------- |
| `CalledNum`        | Request-URI user part                              | deve essere `880203`, `880600`, ecc.          |
| fallback CalledNum | `To` user part                                     | usare solo se il gateway lo mantiene identico |
| `CallerNum`        | `P-Asserted-Identity` user part o `From` user part | scegliere una fonte, testare formato E.164    |
| `CallerName`       | `From` display name                                | sanitizzato; può essere vuoto/numero          |

INVITE atteso, semplificato:

```sip
INVITE sip:880203@pbx.internal.example SIP/2.0
From: "Caller" <sip:+393331234567@voice.example.com>;tag=...
To: <sip:880203@pbx.internal.example>
P-Asserted-Identity: <sip:+393331234567@voice.example.com>
Contact: <sip:gateway-dialog@voice.example.com:5061;transport=tls>
```

`Via`, `Route`, tag, branch, Call-ID e SDP devono essere generati da FreeSWITCH, non copiati dall'esempio.

### Policy Caller ID

Il connector configura quali header valorizzare:

```json
{ "from": "original", "pai": true, "rpid": false }
```

Nel contratto TypeScript la policy equivalente usa `mode: "preserve" | "fixed" | "anonymous"` e i flag `sendPAssertedIdentity`/`sendRemotePartyId`. Il mapping dalla configurazione persistita al connector deve essere esplicito e testato; non interpretare stringhe sconosciute come `preserve`.

- `From`: identità presentata compatibile col trunk;
- `P-Asserted-Identity`: Caller ID originale normalizzato quando 3CX lo accetta dal gateway;
- `Remote-Party-ID`: abilitare solo per interoperabilità legacy verificata;
- `Privacy`: rispettare anonymous/restricted; non deanonimizzare.

3CX deve fidarsi di PAI/RPID **solo** sul trunk autenticato/allowlisted. Il gateway accetta Caller ID originale dal carrier fidato, lo normalizza e rimuove CR/LF/display name pericolosi. Non copiare PAI ricevuto su un trunk anonimo.

Verificare con `sngrep`/PCAP sia l'INVITE gateway → 3CX sia ciò che 3CX presenta all'interno. Se Caller ID diventa il main trunk number, controllare inbound parameter mapping e policy di reformat, non aggiungere header casuali.

## 7. Impedire chiamate non autorizzate

- allowlist firewall tra indirizzi gateway e 3CX;
- Digest o IP peering rigoroso, credenziali uniche e rotazione;
- strict Source Identification e DID associati al trunk corretto;
- catch-all sicuro: mai PSTN, mai route che ritorna al gateway;
- nessuna outbound rule 3CX che permetta al trunk gateway di usare carrier pubblici;
- pattern DID solo `880` + lunghezza ammessa;
- limitazione canali e rate/anomaly alert;
- rifiuto di `REFER`, `Replaces` o metodi non necessari dal trunk se la versione lo consente;
- gestione e alert di tentativi verso DID sconosciuti;
- separazione di rete e nessuna esposizione della console 3CX a Internet senza controllo.

Il gateway non deve diventare un modo per chiamare numeri arbitrari. Anche una destinazione `public_number` configurata nell'applicazione richiede allowlist/policy amministrativa esplicita e non è abilitata dal testo del chiamante.

## 8. Fallback

Preferire una sola autorità per ogni failure:

- il gateway gestisce busy, no-answer, rejected, PBX unavailable e catene tra destinazioni;
- 3CX gestisce membership/overflow interno di una coda se intenzionalmente configurato;
- documentare ogni timeout per evitare due fallback simultanei.

Esempio:

```text
880203 / interno 203 (15 s)
→ gateway riceve busy/no-answer
→ 880600 / coda Amministrazione (25 s)
→ 880900 / operatore
→ 880999 / voicemail
```

Non creare un fallback 3CX che ritorna a un DID gateway: produrrebbe loop. Impostare un massimo di hop nel backend e testare l'intera catena.

## 9. Diagnostica codici SIP

| Codice                        | Interpretazione                               | Controlli                                                                   |
| ----------------------------- | --------------------------------------------- | --------------------------------------------------------------------------- |
| `401 Unauthorized`            | challenge Digest normale o credenziali errate | verificare se segue retry con Authorization, realm/Auth ID/password/orario  |
| `403 Forbidden`               | trunk/source/DID/policy rifiutati             | Source Identification, IP, auth, From/PAI, numero non ammesso, blacklist    |
| `404 Not Found`               | DID/utente o route non riconosciuta           | Request-URI user, CalledNum source, formato DID esatto, inbound assignment  |
| `408 Request Timeout`         | nessuna risposta transazione                  | routing/firewall/NAT/transport, DNS, porta; distinguere da no-answer utente |
| `480 Temporarily Unavailable` | destinazione/registrazione non disponibile    | stato interno, orari, forwarding, mapping failure                           |
| `486 Busy Here`               | destinazione occupata                         | comportamento previsto; verificare fallback gateway                         |
| `503 Service Unavailable`     | trunk/PBX/capacità non disponibile            | canali, licenza, risorse, maintenance; Retry-After se presente              |

Ulteriori casi: `407` è challenge proxy; `488` indica SDP/codec/SRTP incompatibile; `603` è rifiuto esplicito; `600` può indicare busy/capacity nel comportamento 3CX. Mappare cause e Q.850 dagli header/log senza esporli all'agente.

## 10. Audio monodirezionale o assente

Procedere in ordine:

1. confermare che signaling ha 200/ACK e non solo 183;
2. confrontare SDP offer/answer: IP `c=`, porte `m=audio`, codec payload e `a=crypto`;
3. verificare advertised public/private IP su 3CX e FreeSWITCH;
4. controllare firewall stateless/stateful in entrambe le direzioni per i range RTP;
5. disabilitare SIP ALG;
6. catturare contatori RTP su entrambi i lati, non solo “audio percepito”;
7. controllare NAT hairpin e route asimmetriche;
8. provare PCMA soltanto, RTP non cifrato in staging isolato, poi reintrodurre SRTP;
9. controllare transcoding CPU e payload type DTMF;
10. non pubblicare PCAP con audio/PII; cifrare e cancellare secondo retention.

Se i pacchetti partono da FreeSWITCH ma non arrivano a 3CX è rete/NAT; se arrivano ma 3CX non li decodifica è spesso SDP/codec/SRTP; se 3CX invia a un IP privato errato è advertised address/NAT.

## 11. Verificare gli header

Per ogni caso acquisire trace da entrambi i lati e rispondere:

- **Request-URI**: user part è il DID tecnico atteso? dominio/porta/transport sono corretti?
- **To**: contiene lo stesso DID o una forma che il template usa consapevolmente?
- **From**: contiene Caller ID o identità trunk secondo policy? URI è sintatticamente valida?
- **P-Asserted-Identity**: presente una sola volta, E.164, accettato solo dal trunk fidato?
- **Remote-Party-ID**: assente salvo necessità; se presente, privacy corretta?
- **Contact/Via**: indirizzi raggiungibili, rport/received coerenti, nessun IP Docker privato esposto su Internet?

Il `Call-ID` 3CX non deve coincidere con quello carrier/ElevenLabs; FreeSWITCH è B2BUA.

## 12. Evitare loop

- prefisso `880` è valido solo in direzione gateway → 3CX;
- nessun outbound rule 3CX per `880*` torna al trunk gateway;
- nessun default route del trunk gateway chiama un DID pubblico che ritorna al gateway;
- `Diversion`, `History-Info`, `Max-Forwards` e correlation aiutano diagnosi, ma non sostituiscono una topologia aciclica;
- limitare fallback a `MAX_FALLBACK_ATTEMPTS` e impedire cicli nel database;
- allertare chiamate con più origination/risposte del previsto.

Test loop negativo: chiamare un DID sconosciuto `880888`; deve essere rifiutato o finire su una destinazione locale controllata una sola volta, mai tornare al gateway.

## 13. Dimensionare i canali

Per ogni chiamata trasferita 3CX vede normalmente un canale sul trunk gateway. Durante ringing/fallback può esistere sovrapposizione breve tra tentativi; il worker deve chiudere il precedente prima del successivo salvo strategia parallel ring esplicita.

Calcolo minimo:

```text
canali trunk 3CX >= picco chiamate PBX contemporanee
                    + sovrapposizione fallback controllata
                    + margine operativo (20–30%)
```

Verificare anche:

- licenza 3CX per simultaneous calls;
- limite configurato sul trunk (somma inbound/outbound secondo 3CX);
- canali carrier ed ElevenLabs;
- CPU FreeSWITCH, soprattutto con transcoding/SRTP;
- banda: G.711 con IP/UDP/RTP overhead richiede circa 80–100 kbit/s per direzione per gamba, da misurare con rete/VPN reali;
- porte RTP/NAT e conntrack;
- code, utenti e dispositivi capaci di ricevere il carico.

Eseguire soak test e chiamate concorrenti; non dimensionare soltanto sul numero medio.

## 14. Piano di collaudo

- [ ] Trunk associato univocamente al gateway; richiesta da altro IP rifiutata.
- [ ] `880203` chiama solo interno `203` e preserva Caller ID.
- [ ] `880600` chiama solo la coda Amministrazione.
- [ ] DID sconosciuto non accede a PSTN e non genera loop.
- [ ] PCMA e PCMU hanno audio bidirezionale; G.722 solo se abilitato.
- [ ] DTMF RFC2833 funziona nella coda/IVR.
- [ ] Busy, no-answer, reject e unavailable mappano al fallback atteso.
- [ ] CANCEL durante ringing e BYE da entrambe le parti liberano il canale.
- [ ] Hold/re-INVITE/early media non interrompono audio.
- [ ] TLS/SRTP realmente negoziati nella cattura, non soltanto selezionati nella UI.
- [ ] Numero massimo canali produce una failure controllata e osservabile.
- [ ] Chiamata lunga e session timer non causano drop.
- [ ] Dopo upgrade 3CX si ripete il test di contratto.

Solo questo collaudo sul sistema reale autorizza a descrivere l'adapter come validato con quella specifica installazione 3CX.

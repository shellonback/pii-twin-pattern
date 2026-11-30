# PII Twin

**Un pattern architetturale per mascherare i dati personali nelle applicazioni basate su LLM.**

Ogni nota o documento del progetto ha un **gemello protetto**, creato quando il testo entra o cambia. Verso il servizio esterno (un modello AI, un servizio di traduzione, riassunto o ricerca) esce solo il gemello. L'utente legge sempre i nomi veri.

```
NOTA      Chiamata Mario Rossi di Gelateria Bianchi, Via Roma 12. Richiamare Giulia: giulia@bianchi.example
GEMELLO   Chiamata [[PERSONA_14]] di [[AZIENDA_292]], [INDIRIZZO]. Richiamare [[PERSONA_615]]: [EMAIL]

DOMANDA   Quando richiamo Giulia?          →  esce: Quando richiamo [[PERSONA_615]]?
RISPOSTA  Richiama [[PERSONA_615]] di [[AZIENDA_292]] giovedì
L'UTENTE  Richiama Giulia di Gelateria Bianchi giovedì
```

## Obiettivi

- Nessun dato personale arriva in chiaro al servizio esterno: né i dati diretti (nomi, email, telefoni) né quelli indiretti (indirizzi, siti web).
- Le risposte all'utente mostrano i nomi veri.
- L'analisi avviene sul server, una volta sola per ogni testo, non a ogni domanda.
- Quello che uscirà si può controllare e misurare in anticipo su tutto l'archivio.

## Come funziona

![La coppia protetta](docs/flowchart.png)

<sub>Versione modificabile: [`docs/flowchart.drawio`](docs/flowchart.drawio) (diagrams.net o estensione draw.io di VS Code).</sub>

1. **Ingresso.** Regole fisse, dizionario dei nomi conosciuti e Presidio analizzano il testo e creano il gemello.
2. **Aggiornamento.** Se cambia la configurazione, un job in background rigenera le coppie vecchie.
3. **Domanda.** Si cercano le note sugli originali, ma si prendono i gemelli; anche la domanda viene protetta.
4. **Controllo finale.** Regole e dizionario ripassano sul prompt intero, in pochi millisecondi.
5. **Invio.** Un'unica uscita accetta solo testo protetto.
6. **Ritorno.** I codici nella risposta tornano nomi veri.

## Anonimizzare o pseudonimizzare

| Dati | Trattamento | Esempio |
|---|---|---|
| Email, telefoni, codici fiscali, partite IVA, IBAN, indirizzi e CAP | **Anonimizzati**: etichetta senza codice, non tornano | `[EMAIL]`, `[INDIRIZZO]` |
| Persone, aziende, siti web | **Pseudonimizzati**: codice stabile e reversibile | `[[PERSONA_615]]` → Giulia |
| Recapiti nei campi dedicati (rubrica, scheda cliente) | **Esclusi**: non entrano nei testi che escono | — |
| Città | Restano in chiaro: sono un'area, non identificano | `[INDIRIZZO], Bergamo` |

## Le cinque regole

| Regola | Cosa significa |
|---|---|
| **Coppia** | Accanto all'originale si salvano testo protetto, dati trovati (tipo, codice, fiducia), hash dell'originale e versioni. |
| **Hash** | Se l'originale cambia, il testo non esce finché la coppia non è rifatta. |
| **Versione** | Se cambia la configurazione (modello, soglie, parole da non coprire), le coppie vecchie si rigenerano. |
| **Fail-closed** | Se la protezione non riesce, non esce nulla. |
| **Controllo finale** | Prima dell'invio regole e dizionario ripassano il testo intero: coprono i nomi ricordati dopo. |

## Componenti

| Componente | Dove | Cosa fa |
|---|---|---|
| Presidio Analyzer | Container Docker, raggiungibile solo dal server | Trova posizione, tipo e fiducia dei dati personali |
| Modello NER italiano | Dentro Presidio | Riconosce persone, luoghi e aziende dal contesto |
| Tabella dei codici | Database del progetto | Stesso valore, stesso codice. Non esce mai |
| Archivio delle coppie | Database del progetto | Testo protetto, dati trovati, hash, versioni |
| Job delle coppie | Background | Protegge i testi nuovi o cambiati, rigenera i vecchi |
| Unica uscita | Libreria | Controllo finale, invio, ritorno ai nomi |

Di Presidio si usa solo l'**Analyzer**: sostituzione e ritorno restano alla tabella dei codici, che ricorda i codici nel tempo e li mantiene leggibili per il servizio esterno.

## Modelli NER

| | A · rizzo-pii | B · Italian_NER_XXL_v2 |
|---|---|---|
| Licenza | MIT | Apache 2.0 |
| Punto di forza | Indirizzi e recapiti, note lunghe intere | Nomi di persone e aziende, siti, brand |
| Testo letto in un colpo | circa 8.000 token | 512 token (finestre sovrapposte) |
| Peso | 1,2 GB | 0,44 GB |

### Configurazione consigliata: A + B nomi, soglia 0,5

I due modelli lavorano insieme dentro Presidio e un dato è coperto se lo trova almeno uno dei due.

| Scelta | Perché |
|---|---|
| **A su tutti i tipi di dato** | Trova da solo il 100% di indirizzi e recapiti e legge le note lunghe senza spezzarle. |
| **B solo su persone e aziende** | Trova più nomi di A (aziende 87,8% contro 78,4%), ma usato sugli indirizzi ingloba la città nell'indirizzo (108 casi su 214). Limitato ai nomi, succede in 11 casi. |
| **Soglia 0,5** | Alzarla toglie qualche falso allarme ma fa perdere più dati. |

Il costo è il doppio del tempo e della memoria, ma si paga una volta sola, quando il testo entra.

> Il modello italiano predefinito di Presidio (spaCy `it_core_news`) ha licenza non commerciale: va sostituito con uno dei due.

## Risultati della prova

Configurazione consigliata, su 360 testi realistici con 1.463 dati segnati a mano:

| Criterio | Obiettivo | Misurato |
|---|---|---|
| Nomi protetti | ≥ 95% | **95,5%** (884 su 926) |
| Recapiti, indirizzi e CAP | ≥ 98% | **100%** (195 su 195) |
| Siti web in chiaro | circa zero | **0** su 128 |
| Parole sbagliate nel dizionario | circa zero | **0** |
| Ritardo su ogni domanda | ≤ 1 s | **0,1–0,5 s** per modello |
| Prima protezione dell'archivio | in background | circa **25 min** ogni 1.000 note |

## Regole di dettaglio

- **Regole fisse.** Riconoscono i dati con una forma precisa: email, telefoni, codici fiscali, partite IVA, IBAN, indirizzi, siti. Sono veloci e precise, ma non vedono i nomi: per questo servono dizionario e Presidio.
- **Dizionario.** È l'elenco dei nomi già conosciuti, nato dall'anagrafica di clienti e fornitori e arricchito dai nomi che i modelli trovano con certezza. Copre un nome anche dove il modello non lo riconosce, e senza Presidio: per questo regge il controllo finale e il modo prudente. Nella prova, senza dizionario la configurazione consigliata copre l'81% dei nomi, con il dizionario il 95,5%.
- **Due soglie.** Con fiducia ≥ 0,5 il dato si copre; un nome entra nel dizionario solo se A e B sono d'accordo con fiducia ≥ 0,8.
- **Aziende.** Il dizionario registra anche il nome senza forma societaria: «Gelateria Bianchi Srl» → «Gelateria Bianchi».
- **Nomi brevi.** Un nome di una sola parola («Rosa», «Aurora») si riconosce solo con la maiuscola.
- **Parole da non coprire.** Il progetto fornisce l'elenco (marchio, prodotti, categorie); fa parte della versione.
- **Presidio spento.** Le note nuove attendono; la domanda passa in modo prudente: nomi conosciuti con il loro codice, il resto `[NOME]`.
- **Codici deformati.** `[[PERSONA 14]]`, `[PERSONA_14]`, `[[persona_14]]` tornano «Mario Rossi»; un codice inesistente resta com'è.

## Sicurezza della tabella dei codici

- **Cifratura a riposo** (AES-256-GCM) dei valori, con impronta HMAC per ritrovare i codici esistenti.
- **Chiave** in una variabile d'ambiente del server, mai nel database o nei backup.
- **Log** solo in numeri («2 persone, 1 email») e impronta del testo, mai i valori.
- **Nessuna esportazione**: Presidio ascolta solo dentro il server.

## Interfacce

| Interfaccia | Cosa deve fare |
|---|---|
| `Recognizer` | `analyze(text)` → dati trovati (inizio, fine, tipo, fiducia); ha una `version` |
| `CodeStore` | `codeFor(type, value, remember)`, `valueOf(code)`, `dictionary()`; ha una `version` |
| `PairStore` | `get(id)`, `put(pair)`, `stale(version)` |
| `Pair` | id, hash dell'originale, testo protetto, dati trovati, versioni, data |
| `Gate` | `send(text: Protected)` con controllo finale; `reveal(answer)` rimette i valori |
| `Provider` | Collegamento al servizio esterno; riceve solo testo `Protected` |

## Come lo adotta un progetto

1. Avvia Presidio con la configurazione scelta.
2. Crea la coppia per ogni nota o documento nuovo o modificato.
3. Fornisce l'anagrafica dei nomi conosciuti e l'elenco delle parole da non coprire.
4. Sostituisce le chiamate dirette al servizio esterno con il `Gate`.
5. Misura la copertura sui propri testi prima di attivarlo.

## Cosa garantisce e cosa no

| Garantisce | Non garantisce |
|---|---|
| Nessun testo esce senza passare dall'unica uscita | Che il riconoscitore trovi il 100% dei dati: la copertura si misura |
| Esce solo un testo protetto con hash corrispondente | Protezione dalla re-identificazione dal contesto |
| Se qualcosa non funziona, non esce nulla | Protezione da chi controlla già il server |
| Si sa in anticipo cosa uscirà | Che il servizio esterno non inventi un codice: resta com'è |

## Licenza

[Apache 2.0](LICENSE). I modelli NER non sono inclusi nel repository e mantengono le loro licenze: rizzo-pii MIT, Italian_NER_XXL_v2 Apache 2.0, Presidio MIT.

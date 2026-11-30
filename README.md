# PII Twin

**An architectural pattern to mask personal data in LLM-based applications.**

Every note or document in a project has a **protected twin**, created when the text comes in or changes. Only the twin goes out to the external service (an AI model, a translation, summary or search service). The user always reads the real names.

```
NOTE      Call with Mario Rossi of Gelateria Bianchi, Via Roma 12. Call Giulia back: giulia@bianchi.example
TWIN      Call with [[PERSON_14]] of [[COMPANY_292]], [ADDRESS]. Call [[PERSON_615]] back: [EMAIL]

QUESTION  When do I call Giulia back?      →  sent: When do I call [[PERSON_615]] back?
ANSWER    Call [[PERSON_615]] of [[COMPANY_292]] back on Thursday
THE USER  Call Giulia of Gelateria Bianchi back on Thursday
```

## The problem

LLM-based applications send notes and documents to external services, and with them the personal data they contain. Masking the text on every request is slow, since a model must read it each time, and it cannot be checked in advance: what goes out is known only after it has gone.

## Goals

- No personal data reaches the external service in plain text: neither direct data (names, emails, phone numbers) nor indirect data (addresses, websites).
- Answers to the user show the real names.
- Analysis runs on the server, once per text, not on every question.
- What will go out can be checked and measured in advance across the whole archive.

## How it works

![The protected pair](docs/flowchart.png)

<sub>Editable version: [`docs/flowchart.drawio`](docs/flowchart.drawio) (diagrams.net or the draw.io extension for VS Code).</sub>

1. **Intake.** Fixed rules, the dictionary of known names and the recognizer analyze the text and create the twin.
2. **Refresh.** If the configuration changes, a background job regenerates the old pairs.
3. **Question.** Notes are searched on the originals, but their twins are taken; the question is protected too.
4. **Final check.** Rules and dictionary go over the whole prompt again, in a few milliseconds.
5. **Send.** A single exit accepts only protected text.
6. **Return.** Codes in the answer turn back into real names.

## Anonymize or pseudonymize

| Data | Treatment | Example |
|---|---|---|
| Emails, phone numbers, tax codes, VAT numbers, IBANs, addresses and postcodes | **Anonymized**: label without a code, never restored | `[EMAIL]`, `[ADDRESS]` |
| People, companies, websites | **Pseudonymized**: stable, reversible code | `[[PERSON_615]]` → Giulia |
| Contacts in dedicated fields (address book, customer record) | **Excluded**: they never enter the texts that go out | — |
| Cities | Stay in plain text: an area, not an identifier | `[ADDRESS], Bergamo` |

## The five rules

| Rule | Meaning |
|---|---|
| **Pair** | Next to the original are stored the protected text, the findings (type, code, confidence), the hash of the original and the versions. |
| **Hash** | If the original changes, the text does not go out until the pair is rebuilt. |
| **Version** | If the configuration changes (models, thresholds, allow list), old pairs are regenerated. |
| **Fail-closed** | If protection fails, nothing goes out. |
| **Final check** | Before sending, rules and dictionary go over the whole text again: they cover names remembered later. |

## Components

| Component | Where | What it does |
|---|---|---|
| Recognizer service | Docker container, reachable only from the server | Finds position, type and confidence of personal data |
| NER models | Plugged into the recognizer by configuration | Recognize people, places and companies from context |
| Code table | Project database | Same value, same code. Never leaves the project |
| Pair store | Project database | Protected text, findings, hash, versions |
| Pair job | Background | Protects new or changed texts, regenerates old ones |
| Single exit | Library | Final check, send, return to real names |

The reference recognizer is built on **Presidio Analyzer**. Replacement and return stay with the code table, which remembers codes over time and keeps them readable for the external service.

## Recognizer models

The pattern provides the structure: recognizer, code table and pair store. NER models are plugged into the recognizer through configuration: a project can use one or several.

### Multiple models

| Option | Meaning |
|---|---|
| **Any model** | Any token-classification NER model can be added, declared by name, revision and the entity types it covers. |
| **Side by side** | All models analyze the same text; a piece of data is covered if at least one of them finds it. |
| **Entity types per model** | Each model can be limited to some types, e.g. one model on all types and extra models only on people and companies, the hardest data to find. |
| **Long texts** | Texts longer than a model's window are split into overlapping windows, so a name cut at the edge is found whole in the next one. |

Each extra model finds more data but costs time and memory, paid only once, when the text comes in. The service downloads the models when it starts. Choose models whose licence fits your project.

### Confidence threshold

Every finding comes with a confidence between 0 and 1, given by the model that found it.

| Threshold | Effect |
|---|---|
| **Cover: ≥ 0.5** | The data is replaced in the twin. 0.5 is a starting point to tune on your own texts: raising it removes false alarms but loses more data, lowering it covers more but also harmless words. |
| **Remember: ≥ 0.8** | A name enters the dictionary only if all the models covering its type agree with high confidence, never on the word of a single model: its mistake would spread to every text. With only one model, the dictionary grows from the registry alone. |

## Test targets

Before turning it on, each project measures coverage on its own texts, with data annotated by hand, and checks these targets:

| Criterion | Target |
|---|---|
| Names protected | ≥ 95% |
| Contacts, addresses and postcodes | ≥ 98% |
| Websites in plain text | about zero |
| Wrong words in the dictionary | about zero |
| Delay on each question | ≤ 1 s |
| First protection of the archive | in background |

## Detailed rules

- **Fixed rules.** They recognize data with a precise shape: emails, phone numbers, tax codes, VAT numbers, IBANs, addresses, websites. Fast and precise, but blind to names: that is why the dictionary and the recognizer are needed.
- **Dictionary.** The list of names already known, built from the customer and supplier registry and enriched with the names the models find with certainty. It covers a name even where the model misses it, and without the recognizer: this is what makes the final check and the cautious mode work.
- **Companies.** The dictionary also stores the name without the legal form: "Gelateria Bianchi Srl" → "Gelateria Bianchi".
- **Short names.** A one-word name ("Rosa", "Aurora") is recognized only when capitalized.
- **Allow list.** The project provides the words never to cover (brand, products, categories); it is part of the version.
- **Recognizer down.** New notes wait; the question goes through in cautious mode: known names with their code, everything else `[NAME]`.
- **Malformed codes.** `[[PERSON 14]]`, `[PERSON_14]`, `[[person_14]]` turn back into "Mario Rossi"; a code that does not exist stays as it is.

## Code table security

- **Encryption at rest** (AES-256-GCM) of the values, with an HMAC fingerprint to find existing codes.
- **Key** in a server environment variable, never in the database or in backups.
- **Logs** only in numbers ("2 people, 1 email") and a text fingerprint, never the values.
- **No export**: the recognizer listens only inside the server.

## Interfaces

| Interface | What it must do |
|---|---|
| `Recognizer` | `analyze(text)` → findings (start, end, type, confidence); has a `version` |
| `CodeStore` | `codeFor(type, value, remember)`, `valueOf(code)`, `dictionary()`; has a `version` |
| `PairStore` | `get(id)`, `put(pair)`, `stale(version)` |
| `Pair` | id, hash of the original, protected text, findings, versions, date |
| `Gate` | `send(text: Protected)` with the final check; `reveal(answer)` puts the values back |
| `Provider` | Connection to the external service; receives only `Protected` text |

## How a project adopts it

1. Starts the recognizer with the chosen models and configuration.
2. Creates the pair for every new or changed note or document.
3. Provides the registry of known names and the allow list.
4. Replaces direct calls to the external service with the `Gate`.
5. Measures coverage on its own texts before turning it on.

## What it guarantees and what it does not

| Guarantees | Does not guarantee |
|---|---|
| No text goes out without passing through the single exit | That the recognizer finds 100% of the data: coverage is measured |
| Only protected text with a matching hash goes out | Protection from re-identification through context |
| If something fails, nothing goes out | Protection from whoever already controls the server |
| You know in advance what will go out | That the external service does not invent a code: it stays as it is |

## License

[Apache 2.0](LICENSE). NER models keep their own licences; Presidio is MIT.

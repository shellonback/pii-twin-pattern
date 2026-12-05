# PII Twin reference

Details of the reference implementation in this repository. The [README](../README.md) explains the pattern; this page lists the rules the code follows, the settings a project tunes and the contracts it implements.

- [Treatments](#treatments)
- [Detailed rules](#detailed-rules)
- [Recognizer models](#recognizer-models)
- [Confidence thresholds](#confidence-thresholds)
- [Test targets](#test-targets)
- [Code table security](#code-table-security)
- [Interfaces](#interfaces)
- [Flowchart](#flowchart)

## Treatments

Each project chooses the data types to find and how to treat them (`types` in `defineConfig`). By default:

| Data | Treatment | Example |
|---|---|---|
| People and companies (`PERSON`, `NAME`, `COMPANY`) | **Pseudonymized**: stable, reversible code | `[[PERSON_615]]` → Liam |
| Any other type found (emails, phone numbers, IBANs, addresses, websites…) | **Label** without a code, never restored | `[EMAIL]`, `[ADDRESS]` |
| Types the project sets to `keep` | Stay in plain text, e.g. cities: an area, not an identifier | `[ADDRESS], Springfield` |

Contacts that live in dedicated fields (address book, customer record) are best kept out of the texts that go out at all: that is a choice of the adopting project, not something the library enforces.

## Detailed rules

- **Patterns.** They recognize data with a precise shape: emails, phone numbers, IBANs, credit cards, IP addresses, websites and national IDs of the countries the project enables. Fast and precise, but blind to names: that is why the NER models and the dictionary are needed.
- **Own patterns.** A project adds its own with a regular expression. The standard configuration has two, because the standard email and website patterns want a public domain: they cover internal and reserved ones too (`anna@corp.local`, `https://crm.corp.local`).
- **Dictionary.** The list of names already known, built from the project's registry (customers, suppliers) and enriched with the names the models find with certainty. It covers a name even where a model misses it.
- **Companies.** The dictionary also stores the name without the legal form: "Bluefin Logistics Ltd" → "Bluefin Logistics".
- **Short names.** A one-word name ("Grace", "Hope") is recognized only when capitalized.
- **Allow list.** The project provides the words never to cover (brand, products, categories); it is part of the version.
- **Recognizer down.** The service stops: new notes wait and the question is not sent, because it cannot be protected. Pairs already saved stay valid; nothing goes out until the recognizer is back.
- **One text that fails.** If the recognizer answers but one text cannot be protected (too long, too slow), only that text stops: the question fails alone and the gate stays open; the note is skipped, never sent, and tried again at every round.
- **Overlapping findings.** They become one stretch. It gets a code only if findings of that type cover it all; otherwise a label: an email with a company name inside stays `[EMAIL]`, and a value nobody found as one piece never enters the code table.
- **Names learned later.** A pair that still shows a name the dictionary now knows is made again the first time it is read; the final check covers it in the meantime.
- **Malformed codes.** `[[PERSON 14]]`, `[PERSON_14]`, `[[person_14]]` turn back into "Emma Clarke"; a code that does not exist stays as it is.
- **Typed codes.** Only the codes the protection put in a prompt turn back into values. A code typed in a question or a note is plain text: nobody reads the code table by asking for its codes.

## Recognizer models

The pattern provides the structure: recognizer, code table and pair store. NER models and patterns are plugged into the recognizer through configuration: a project can use one or several, and enables only the patterns that fit its countries and data.

### Multiple models

| Option | Meaning |
|---|---|
| **Any model** | Any token-classification NER model can be added, declared by name, revision and the entity types it covers. |
| **Side by side** | All models analyze the same text; a piece of data is covered if at least one of them finds it. |
| **Entity types per model** | Each model can be limited to some types, e.g. one model on all types and extra models only on people and companies, the hardest data to find. |
| **Long texts** | Texts longer than a model's window are split into overlapping windows, so a name cut at the edge is found whole in the next one. |
| **Texts at the same time** | Each model reads two texts at once by default, sharing its weights: a long note in the background does not make a question wait. |

Each extra model finds more data but costs time and memory, paid only once, when the text comes in. The service downloads the models when it starts. Choose models whose licence fits your project.

The standard configuration ([`recognizer/models.example.yaml`](../recognizer/models.example.yaml)) finds people, companies, places and the listed patterns. It has no source for street addresses and postcodes: a project that needs `[ADDRESS]` adds a model with an address label and maps it to `ADDRESS`.

## Confidence thresholds

Every finding comes with a confidence between 0 and 1, given by the model that found it.

| Threshold | Effect |
|---|---|
| **Cover: ≥ 0.5** | The data is replaced in the twin. 0.5 is a starting point to tune on your own texts: raising it removes false alarms but loses more data, lowering it covers more but also harmless words. |
| **Remember: ≥ 0.8** | A value gets a code, and enters the dictionary, only if its type is set to be coded and its confidence is high. Below that it gets a label: a doubtful value never enters the code table, or its mistake would spread to every text. |

## Test targets

These are targets to check, not measurements of this repository: no coverage figure is published here, because coverage depends on the texts, the language and the models of each project.

Before turning it on, each project measures coverage on its own texts, with data annotated by hand, and checks these targets:

| Criterion | Target |
|---|---|
| Names protected | ≥ 95% |
| Contacts, addresses and postcodes | ≥ 98% |
| Websites in plain text | about zero |
| Wrong words in the dictionary | about zero |
| Delay on each question | ≤ 1 s |
| First protection of the archive | in background |

`npm run measure` (see the [demo](../examples/demo/README.md#measure-the-coverage)) checks them on an annotated test set.

## Code table security

- **Encryption at rest** (AES-256-GCM) of the values, with an HMAC fingerprint to find existing codes.
- **Key** in a server environment variable, never in the database or in backups. It can be changed with the service stopped (`rotateVaultKey`): codes keep their numbers.
- **Register** of what left: numbers, codes and a fingerprint of the prompt; old records are deleted when the project decides (`exits.prune`).
- **Logs** only in numbers ("2 people, 1 email") and a text fingerprint, never the values.
- **No export**: the recognizer listens only inside the server; it receives the texts in clear and has no login, so its port is never published to the network.

The protected text of each pair is stored as it is: it holds codes and labels only. The originals are never copied into the vault.

## Interfaces

| Interface | What it must do |
|---|---|
| `Recognizer` | `analyze(text, { mode, timeout })` → findings (start, end, type, confidence, source) with the `version` that made them; `version()` |
| `CodeStore` | `codeFor(type, value)`, `valueOf(code)`, `forget(type, value)`, `list()` |
| `PairStore` | `get(id)`, `save(pair)`, `outdated(versions, limit)`, `delete(id)`, `list()` |
| `NoteSource` | Reads the project's notes: `get(id)`, `changedSince(cursor, limit)` |
| `NameSource` | The project's registry, read only: `names()`, `allowList()` |
| `RememberedNames` | Names the library learned, kept in the vault: `list()`, `add(name)`, `remove(name)` |
| `FailedNotes` | Notes the job could not protect, tried again at every round: `list()`, `add(id, reason)`, `remove(id)` |
| `ExitLog` | Register of what left: `sent(entry)`, `failed(entry)`, `get(id)`, `list()`, `prune(before)` |
| `Pair` | id, hash of the original, protected text, replaced spans, versions (recognizer and configuration), date |
| `Gate` | `ask(question, { notes })` protects, runs the final check, sends and returns answer, prompt and exit id; `reveal(answer, exit)` puts the values of that sending back |
| `Provider` | Connection to the external service: `complete(prompt)` receives only `Protected` text |

## Flowchart

![The protected pair](flowchart.png)

The chart shows the logic, not every code path: where it says a note with a missing or mismatched pair is excluded, the implementation first tries to make the pair again and leaves the note out, or stops the request, only if that fails; and what the final check finds is covered rather than rejected.

<sub>Editable version: [`flowchart.drawio`](flowchart.drawio) (diagrams.net or the draw.io extension for VS Code).</sub>

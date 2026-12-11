# PII Twin reference

Details of the reference implementation in this repository. The [README](../README.md) explains the pattern; this page lists the rules the code follows, the settings a project tunes and the contracts it implements.

- [Treatments](#treatments)
- [Detailed rules](#detailed-rules)
- [Recognizer models](#recognizer-models)
- [Settings](#settings)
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
- **Overlapping findings.** They become one stretch, and the type that covers it all wins. It gets a code only if findings of that type cover it all; otherwise a label: an email with a company name inside stays `[EMAIL]`, and a value nobody found as one piece never enters the code table.
- **Rules and models.** A value found by a pattern counts as certain. Between NER models, the confidence of a value is the lowest among the models that cover its type: one doubtful model is enough for a label instead of a code.
- **Edges.** Spaces and punctuation at the edges of what a model finds are left out; the final dot of an abbreviation ("Bros.") stays.
- **Name pieces.** A model that tags given names and surnames apart can join them (`join`): pieces next to each other become one person, while less sure pieces stay apart.
- **Titles.** Capitalised words after a title (`honorifics`, e.g. "Dr. Walsh") are a person. With a dot the title is found in any case; without one, only as written, so "I miss Paris" stays as it is.
- **Same value, same code.** Values are compared in one standard form: case, accents, spaces, emoji and separators are ignored, an email loses `mailto:`, a website its scheme and `www.`, a company its legal form, a phone number becomes `+` and digits (numbers without a calling code take `phonePrefix`). A project extends the form with `canonical`, e.g. to drop the leading 0 of its national numbers.
- **Deleted notes.** A periodic pass (`reconcile`) removes the pairs whose note no longer exists: notes regenerated, a vault pulled, files removed by hand. If no note at all is found, it deletes nothing and logs a warning: an empty answer is more likely a wrong query.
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

## Settings

Options added on top of thresholds, types and lists; anything left out takes the default.

| Option | Where | Default | Effect |
|---|---|---|---|
| `phonePrefix` | `defineConfig` | `+1` | Calling code given to phone numbers written without one |
| `canonical` | `defineConfig` | none | The project's own form of values, with a `version`: when it changes, the vault merges the codes again |
| `exitRetention` | `openVault` | 24 hours | Age after which the register's records are deleted; `Infinity` keeps them |
| `finalCheck` | `createGate` | `cover` | `block` sends nothing when the final check finds a value, and throws `FinalCheckError` |
| `schedule.reconcileEvery` | `createTwin` | 24 hours | How often the job looks for pairs whose note is gone; it also runs on the first round |
| `join` | recognizer model | none | Types of name pieces to join into one person |
| `honorifics` | recognizer pattern | English titles | Titles that announce a name |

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
- **Register** of what left: numbers, codes, labels, the provider and the protected prompt, encrypted and read only by id (`exits.prompt`). Records older than `exitRetention` are deleted at opening and after each sending; `exits.prune` deletes them earlier.
- **Merged codes.** When the standard form changes, the vault merges at opening the codes of the same value: the oldest code stays, the others are retired and removed at the next merge.
- **Logs** only in numbers ("2 people, 1 email") and a text fingerprint, never the values.
- **No export**: the recognizer listens only inside the server; it receives the texts in clear and has no login, so its port is never published to the network.

The protected text of each pair is stored as it is: it holds codes and labels only. The originals are never copied into the vault.

## Interfaces

| Interface | What it must do |
|---|---|
| `Recognizer` | `analyze(text, { mode, timeout })` → findings (start, end, type, confidence, source) with the `version` that made them; `version()` |
| `CodeStore` | `codeFor(type, value)`, `valueOf(code)`, `forget(type, value)`, `list()` |
| `PairStore` | `get(id)`, `save(pair)`, `outdated(versions, limit)`, `delete(id)`, `list()`, `ids({ after, limit })`, `count(versions)` (total and up-to-date pairs) |
| `NoteSource` | Reads the project's notes: `get(id)`, `changedSince(cursor, limit)`; optionally `existing(ids)`, which notes still exist, in one query |
| `NameSource` | The project's registry, read only: `names()`, `allowList()` |
| `RememberedNames` | Names the library learned, kept in the vault: `list()`, `add(name)`, `remove(name)` |
| `FailedNotes` | Notes the job could not protect, tried again at every round: `list()`, `add(id, reason)`, `remove(id)` |
| `ExitLog` | Register of what left: `sent(entry)`, `failed(entry)`, `get(id)`, `list()`, `prompt(id)`, `prune(before)` |
| `Pair` | id, hash of the original, protected text, replaced spans, versions (recognizer and configuration), date. Each span also says where the value was in the original (`sourceStart`, `sourceEnd`), e.g. to highlight it in the note |
| `Gate` | `ask(question, { notes })` protects, runs the final check, sends and returns answer, prompt and exit id; `reveal(answer, exit)` puts the values of that sending back |
| `Provider` | Connection to the external service: `complete(prompt)` receives only `Protected` text; an optional `name` goes into the register |

## Flowchart

![The protected pair](flowchart.png)

The chart shows the logic, not every code path: where it says a note with a missing or mismatched pair is excluded, the implementation first tries to make the pair again and leaves the note out, or stops the request, only if that fails; and what the final check finds is covered rather than rejected.

<sub>Editable version: [`flowchart.drawio`](flowchart.drawio) (diagrams.net or the draw.io extension for VS Code).</sub>

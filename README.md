# PII Twin Pattern

**An architectural pattern, with a reference implementation, for protecting documents before they reach an LLM.**

Anonymization tools and NER models already exist. What we were missing at Shellonback was a pattern around them: one that decides *when* a document gets protected, keeps references consistent *across* documents, and controls *what* actually reaches the LLM. This repository is that pattern, as we use it, with code you can run.

## The idea in one example

Every document gets a **protected twin**, made when the document comes in or changes and saved for later. Only twins are sent out.

```
doc-1   Meeting notes. Emma Clarke of Bluefin Logistics Ltd approved the renewal for 2027.
        Send the contract to emma.clarke@bluefin.example.
twin    Meeting notes. [[PERSON_1]] of [[COMPANY_1]] approved the renewal for 2027.
        Send the contract to [EMAIL].

doc-2   Support ticket. Bluefin Logistics reported a late delivery.
        Emma Clarke asked for a call back on +44 20 7946 0958.
twin    Support ticket. [[COMPANY_1]] reported a late delivery.
        [[PERSON_1]] asked for a call back on [PHONE].
```

- **People and companies get stable codes.** `[[PERSON_1]]` is Emma Clarke in every document of the project, so the LLM can still reason across texts. This is **reversible pseudonymization**: the project can turn a code back into the name.
- **Emails, phone numbers, IBANs and addresses become labels.** `[EMAIL]` has no entry in the code map, so the system cannot restore it.
- **The code map stays in the project, encrypted.** It never goes out with a prompt.
- **A single exit sends the text.** It checks each twin against its document, runs a final check on the whole prompt, and sends nothing if protection cannot be completed.

Recognition can miss things (false negatives), so coverage has to be measured on your own documents. This is not anonymization, and it does not make a project compliant by itself.

## Try it in two minutes

Requirements: Node ≥ 22.18. No Docker, no API key, no network after `npm install`.

```bash
git clone https://github.com/shellonback/pii-twin-pattern.git
cd pii-twin-pattern
npm install
npm run quickstart
```

[`examples/quickstart/quickstart.ts`](examples/quickstart/quickstart.ts) runs the real library on the two invented documents above and prints, in order: the originals, the two twins, the code map, the exact prompt the LLM would receive, the answer before and after the names are put back, and a send that is blocked. Abridged output:

```
4. A question: this is the whole text the AI service receives
asked     What did Emma Clarke agree, and how do I reach her?

Answer from the documents.

Values in [[double brackets]] are hidden: write them exactly as given.

Notes:
[1] Meeting notes. [[PERSON_1]] of [[COMPANY_1]] approved the renewal for 2027. Send the contract to [EMAIL].
[2] Support ticket. [[COMPANY_1]] reported a late delivery. [[PERSON_1]] asked for a call back on [PHONE].

Question: What did [[PERSON_1]] agree, and how do I reach her?

5. The answer: codes turn back into names, labels stay labels
service   [[PERSON_1]] of [[COMPANY_1]] approved the renewal. Send the contract to [EMAIL] and call back on [PHONE].
user      Emma Clarke of Bluefin Logistics Ltd approved the renewal. Send the contract to [EMAIL] and call back on [PHONE].

6. A blocked send: doc-2 changes while the recognizer is down
blocked   PII Twin gate is closed: Recognizer unreachable
register  error, stage "protect", reason "Recognizer unreachable"
service   received nothing (1 prompt in total, the one of step 4)
```

What is real and what is a stand-in in the quickstart:

| Real library code | Stand-in, defined in the script |
|---|---|
| Twins, hashes and versions, code map, encrypted vault, gate, final check, exit register, putting names back | The recognizer: two regular expressions (email, phone). It has no NER model, so the names are found because they are in the project's registry |
| | The LLM: a mock that answers with the codes it received. The repository ships no client for a real LLM |

The [full demo](examples/demo/README.md) replaces the stand-in with the reference recognizer (NER model and patterns, in Docker) and adds a web page that shows each note next to its twin, the prompt, the code table and the register. It needs Docker and a one-time model download, so it takes longer than the quickstart.

## How it works

```mermaid
flowchart LR
    subgraph project["Your project"]
        doc["Document<br/>new or changed"]
        rec["Recognizer<br/>dictionary, NER, patterns"]
        subgraph vault["Vault"]
            twins[("Twins<br/>protected text,<br/>hash, versions")]
            codes[("Code map<br/>encrypted")]
        end
        gate{{"Gate<br/>single exit,<br/>final check"}}
        user["User"]
    end
    llm["LLM"]

    doc -->|"on intake or change"| rec
    rec -->|"saves twin"| twins
    rec <-->|"same value, same code"| codes
    user -->|"question"| gate
    twins -->|"twins only"| gate
    gate -->|"codes and labels only"| llm
    llm -->|"answer with codes"| gate
    codes -.->|"names back"| gate
    gate -->|"answer with names"| user
```

1. **Intake.** When a document is new or changed, the dictionary of known names and the recognizer analyze it once. The twin is saved with the hash of the original and the versions that produced it.
2. **Question.** The project searches its original documents, then hands the gate the ids. The gate takes their twins and protects the question too.
3. **Final check.** The dictionary and the recognizer's patterns go over the whole prompt once more.
4. **Send.** The gate sends the prompt, records the sending, and puts the names back into the answer.

A step-by-step flowchart is in [`docs/reference.md`](docs/reference.md#flowchart).

### What the code checks

| Rule | What the implementation does |
|---|---|
| **Hash** | Each twin stores a keyed hash (HMAC-SHA256) of its original. Before a twin is used, the hash of the current document is compared: if it differs, the twin is made again first. |
| **Versions** | Each twin stores the recognizer's version and a fingerprint of the configuration (thresholds, types, allow list, legal forms). When either changes, a background job regenerates the old twins, and the gate does the same for any twin it reads. |
| **Final check** | Before sending, the dictionary and the recognizer in patterns-only mode run on the complete prompt, instructions included. Anything they find is covered, and the gate logs how many values that was. It catches names learned after a twin was made; it does not run the NER models again. |
| **Fail-closed** | If the question or a twin cannot be protected, nothing is sent. When a service is down (recognizer, project registry, vault) the gate closes for everyone and retries on a timer; when one text fails, only that request fails. Both leave a record. |
| **Single exit** | `Provider.complete()` accepts only the `Protected` type, which only the library can produce. This is a compile-time guarantee: the project still has to route its LLM calls through the gate. |
| **Reversal** | Only the codes placed in a prompt by the protection are turned back in its answer. A code typed by a user stays plain text, so nobody can read the code map by asking for codes. |
| **Register** | Every passage through the gate is recorded with counts by type, the codes sent and a keyed fingerprint of the prompt. Values and prompts are not stored. |

The code map is encrypted at rest with AES-256-GCM; the key comes from the project's environment and is not stored in the vault. More rules and edge cases are in [`docs/reference.md`](docs/reference.md).

## Limits

| It does | It does not |
|---|---|
| Send only text that passed through the gate, if the project routes its calls there | Find 100% of personal data: the recognizer has false negatives, and coverage must be measured on your documents |
| Rebuild a twin whose document or configuration changed, before using it | Anonymize: codes are reversible by design, and pseudonymized data is still personal data |
| Send nothing when protection cannot be completed | Prevent re-identification from context ("the CEO of the only shipping company in town") |
| Let you inspect and measure what would leave, in advance | Make a project compliant with any regulation by itself |
| Keep the code map encrypted and inside the project | Protect against someone who already controls the server and its key |

This repository publishes no coverage figures. [`npm run measure`](examples/demo/README.md#measure-the-coverage) computes them for a test set you annotate, against the [test targets](docs/reference.md#test-targets) we use as a starting point.

## Adopting it in another project

The pattern is the part to keep: twins made at intake, stable codes in an encrypted map, hash and versions on every twin, one exit with a final check. The components behind it are contracts, and each one can be replaced.

| Component | Contract | What this repository ships | Replaceable with |
|---|---|---|---|
| Recognizer | `Recognizer` | An HTTP client and a Python service ([`recognizer/`](recognizer)) that combines [Microsoft Presidio](https://github.com/microsoft/presidio) pattern recognizers with Hugging Face token-classification NER models chosen by configuration | Anything that returns spans with a type and a confidence. For Italian texts, for example, a spaCy pipeline such as `it_core_news_lg` could sit behind the same contract; that integration is not included and would need a small adapter |
| Documents and known names | `NoteSource`, `NameSource` | `createSqlAdapter`: five read-only queries on the project's own tables | Any source with an id, a text and a change date |
| Vault | `Vault` | SQLite through `node:sqlite`, one file | Another store that implements the same interfaces |
| LLM | `Provider` | `createMockProvider` only | Your own client, wrapped in `complete(prompt)` |

The standard recognizer configuration ([`recognizer/models.example.yaml`](recognizer/models.example.yaml)) is set up for English. Other languages need their own model, language setting, phone regions and legal forms.

Steps for a Node project:

1. Start a recognizer with the models and patterns that fit your language and data.
2. Point the adapter at your documents and at your registry of known names; add an allow list of words never to cover.
3. Start the twin: it protects the existing documents in the background, then the new and changed ones.
4. Replace direct calls to the LLM with `gate.ask(question, { notes: ids })`.
5. Measure coverage on your own annotated texts before turning it on.

```ts
// key: 32 bytes from the environment; notes, names: your adapter; provider: your LLM client.
const config = defineConfig();
const vault = openVault({ path: "pii-twin-vault.sqlite", key, config });
const recognizer = createHttpRecognizer({ url: recognizerUrl });
const twin = createTwin({ config, vault, recognizer, notes, names });
const gate = createGate({ twin, codes: vault.codes, exits: vault.exits, provider, config });
await twin.start();

const { answer, prompt } = await gate.ask(question, { notes: ids });
```

The complete version, with the SQL adapter, error handling and key rotation, is in the demo's [From the demo to a project](examples/demo/README.md#from-the-demo-to-a-project). Projects in other languages can call a small Node sidecar over HTTP, as the demo's [Python client](examples/demo/clients/ask.py) does.

## Repository

| Path | Content |
|---|---|
| [`packages/pii-twin`](packages/pii-twin) | The library (TypeScript, no runtime dependencies): twin, vault, gate, dictionary, adapters |
| [`recognizer`](recognizer) | The reference recognizer service (Python, FastAPI, Presidio, transformers), built as a Docker image |
| [`examples/quickstart`](examples/quickstart) | The two-document script above |
| [`examples/demo`](examples/demo) | The full demo: sidecar, web page, coverage measure |
| [`docs/reference.md`](docs/reference.md) | Detailed rules, thresholds, test targets, vault security, interfaces, flowchart |

**Status.** This is a reference implementation at version 0.0.0: it runs from this repository, and its API may still change. The library is used from source through the workspace; the examples do not rely on a published npm package or Docker image.

```bash
npm run typecheck   # library types
npm test            # library tests
npm run quickstart  # the two-document script, with its own checks
```

## Contributing and reporting

- Questions, ideas and bugs: [open an issue](https://github.com/shellonback/pii-twin-pattern/issues). Use invented data only, never a real document.
- Changes: see [CONTRIBUTING.md](CONTRIBUTING.md).
- Vulnerabilities: see [SECURITY.md](SECURITY.md); please do not report them in a public issue.
- Conduct: see [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## License

[MIT](LICENSE) for the code in this repository. NER models are downloaded by the recognizer at setup and are not part of the repository: each keeps its own licence, so check that the ones you configure fit your project. The model in the standard configuration, `dslim/distilbert-NER`, is published as Apache-2.0 on its model card and was trained on CoNLL-2003; the card does not state the terms of that dataset.

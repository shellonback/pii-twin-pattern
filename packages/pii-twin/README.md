# @shellonback/pii-twin

Reference implementation of the [PII Twin pattern](https://github.com/shellonback/pii-twin-pattern): protect documents before they reach an LLM.

Every document gets a **protected twin**, made when the document comes in or changes and saved for later. Only twins are sent out.

- People and companies get stable codes (`[[PERSON_1]]`, `[[COMPANY_1]]`) across every document of the project, so the LLM can still reason across texts. The project can turn a code back into the name.
- Emails, phone numbers, IBANs and addresses become labels (`[EMAIL]`, `[PHONE]`) that cannot be turned back.
- The code map stays in the project, in an encrypted SQLite vault. It never goes out with a prompt.
- A single exit (the gate) checks each twin against its document, runs a final check on the whole prompt, and sends nothing if protection cannot be completed.

Recognition can miss things, so coverage has to be measured on your own documents. This is not anonymization, and it does not make a project compliant by itself.

## Install

```bash
npm install @shellonback/pii-twin
```

Requires Node ≥ 22.13 (it uses `node:sqlite`). ESM only.

## Usage

```ts
import { createGate, createHttpRecognizer, createTwin, defineConfig, openVault } from "@shellonback/pii-twin";

const config = defineConfig();
const vault = openVault({ path: "pii-twin.sqlite", key: projectKey, config }); // key: 32 bytes, kept by the project
const recognizer = createHttpRecognizer({ url: "http://localhost:8000" });    // the reference recognizer service
const twin = createTwin({ config, vault, recognizer, notes, names });        // notes and names: your own sources
const gate = createGate({ twin, codes: vault.codes, exits: vault.exits, provider, config });

await twin.runJob(); // makes or refreshes the twins of changed documents

const { prompt, answer } = await gate.ask("What did Emma Clarke agree?", { notes: ["doc-1", "doc-2"] });
// prompt: the only text the provider received, with codes and labels
// answer: the provider's answer with the codes turned back into names
```

`notes`, `names` and `provider` are small interfaces you implement for your project (or build with `createSqlAdapter` and `createMockProvider`).

A runnable end-to-end script, a demo with a web interface, the recognizer service and the full reference are in the [repository](https://github.com/shellonback/pii-twin-pattern):

- [Quickstart](https://github.com/shellonback/pii-twin-pattern/tree/main/examples/quickstart)
- [Reference](https://github.com/shellonback/pii-twin-pattern/blob/main/docs/reference.md)

## License

MIT © ShellOnBack S.r.L.

# PII Twin demo

> In a hurry? [`npm run quickstart`](../quickstart) shows the pattern on two documents in one script, with no Docker and no model download. This demo is the full path, with the reference recognizer and a web page.

A local sidecar that shows the whole path of the data: the project's notes are protected in the background, a question passes through the gate, and the page shows the exact prompt that would reach the AI service.

- **Project database**: `project.sqlite`, created from `data.json` (fictional notes, registry and allow list).
- **Adapter**: `adapter.ts` connects that database to the library with `createSqlAdapter` on a read-only connection: a real project writes the same five queries for its own tables.
- **Sidecar**: `server.ts` runs the library, the adapter and the gate, and serves the page. The AI service is a mock: nothing leaves the computer.

## Run it

Requirements: Node ≥ 22.18 and Docker.

1. Configure the recognizer: copy `recognizer/models.example.yaml` to `recognizer/models.yaml`. The standard configuration already fits the demo's English test set.

2. Build the recognizer image and download the models once (the only step that goes online):

   ```bash
   docker build --target runtime -t pii-twin-recognizer recognizer
   docker run --rm -v pii-twin-models:/models \
     -v "$PWD/recognizer/models.yaml:/config/models.yaml:ro" pii-twin-recognizer download
   ```

3. Start the recognizer (offline, from the model volume):

   ```bash
   docker run --rm -p 127.0.0.1:8000:8000 -v pii-twin-models:/models \
     -v "$PWD/recognizer/models.yaml:/config/models.yaml:ro" pii-twin-recognizer
   ```

   The port is published on `127.0.0.1` only: the recognizer receives the texts in clear and has no login, so it must never be reachable from the network. It refuses texts longer than 500,000 characters (`-e PII_TWIN_MAX_CHARS=...` to change it), and each model reads two texts at the same time (`-e PII_TWIN_WORKERS=...`), so a long note of the job does not make a question wait; the workers share the model's weights.

4. In another terminal, from the repository root, start the demo:

   ```bash
   npm install
   export PII_TWIN_KEY="$(node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))")"
   export RECOGNIZER_URL=http://localhost:8000
   npm run demo
   ```

   Keep the same `PII_TWIN_KEY` between runs: the vault refuses any other key. Open the address printed in the terminal.

| Variable | Meaning |
|---|---|
| `PII_TWIN_KEY` | 32 bytes in base64: the vault key |
| `RECOGNIZER_URL` | Address of the recognizer service |
| `HOST`, `PORT` | Where the sidecar listens (default `127.0.0.1:3000`) |
| `DEMO_HOSTS` | Other `name:port` the sidecar is reached by, comma separated; requests for any other host, or from another site, are refused |

## The page

- **Twin**: the before and after. Every note of the test set on the left, as the project stores it, and its protected twin on the right, the only text that can leave. Each value is marked on both sides (codes in blue, labels in orange): point at one to see what stands for it. **{ } JSON** under a pair lists what was found, each original next to its twin. The box at the top makes the twin of any text you write.
- **Ask**: write a question or pick one of the examples, and follow it in four steps: the question and its twin; the notes the project found, each with its twin; the whole prompt, exactly as the AI service receives it; the answer as the AI service wrote it, with codes, and as the user reads it, with the names back. The JSON at the end holds the whole sending.
- **Codes**: the code table of the vault, values in clear (only on this machine).
- **Register**: every passage through the gate, successful or not, with counts and codes only. `{ } JSON` shows the records as the vault keeps them.

The examples come from `questions` in `data.json`: each says which case it shows (`case`, on hover), what must not appear in clear in the prompt (`hidden`) and what must stay (`kept`).

Stop the recognizer and ask again: the gate closes, nothing is sent and the register shows the error.

## Try your own data

- **Notes, names and allow list**: edit `data.json`. `registry` holds the known names (`value`, `type`), `allowList` the words never masked, `notes` the texts (`id`, `text`), `questions` the examples shown on the page. `hidden` and `kept` say what must not appear in clear and what must stay. Then stop the demo, run `npm run seed -w @shellonback/pii-twin-demo` and start it again (see [Reset](#reset)).
- **Models**: edit `recognizer/models.yaml` (name, revision and labels of each model, language, patterns), run the `download` command again and restart the recognizer. The version changes, so the demo regenerates the pairs by itself.
- **AI service**: the demo uses `createMockProvider()` from the library, with an answer that writes back the codes of the question, as a service that saw only codes would: nothing leaves the computer. The prompt returned by `gate.ask` shows what a real service would receive.

Use fictional data only: the Twin, Ask and Codes tabs show values in clear.

## Measure the coverage

`hidden` and `kept` on the notes and questions of `data.json` are the hand-made annotations of the test set. A hidden value is `{ "value": "Emma Clarke", "type": "PERSON" }`; a plain string works too, but is counted under no target. With the recognizer running:

```bash
RECOGNIZER_URL=http://localhost:8000 npm run measure
```

It rebuilds `project.sqlite` from `data.json`, protects every note and question in a vault kept in memory, and prints:

- the hidden values covered, against each test target (names ≥ 95%; contacts, addresses and postcodes ≥ 98%; websites 100%) and type by type;
- the kept values left in clear;
- the names the library learned that are not among the annotated values: wrong words in the dictionary;
- the slowest question, against the target of 1 s.

Every value still in clear is listed. It ends with an error when a target is missed, so it can run in a pipeline. Put your own annotated texts in `data.json` to check the [test targets](../../docs/reference.md#test-targets) before turning the pattern on.

## From the demo to a project

Once the demo behaves as expected, a Node project uses the same pieces of the library, as `server.ts` does:

```ts
import { createGate, createHttpRecognizer, createMockProvider, createSqlAdapter, createTwin, defineConfig, openVault } from "@shellonback/pii-twin";

// The project's own driver, on a read-only connection, and five queries on its tables.
const { notes, names } = createSqlAdapter({
  query: (sql, params) => db.query(sql, params),
  sql: {
    note: "SELECT id, body AS text, changed_at AS updated_at FROM crm_notes WHERE id = ?",
    firstChanged: "SELECT id, body AS text, changed_at AS updated_at FROM crm_notes ORDER BY changed_at, id LIMIT ?",
    changedAfter: "SELECT id, body AS text, changed_at AS updated_at FROM crm_notes WHERE (changed_at, id) > (?, ?) ORDER BY changed_at, id LIMIT ?",
    names: "SELECT name AS value, kind AS type FROM customers",
    allowList: "SELECT word FROM pii_allow_list",
  },
});

const config = defineConfig();
const key = Buffer.from(process.env.PII_TWIN_KEY ?? "", "base64");
const vault = openVault({ path: "pii-twin-vault.sqlite", key, config });
const recognizer = createHttpRecognizer({ url: process.env.RECOGNIZER_URL ?? "" });
const twin = createTwin({ config, vault, recognizer, notes, names });
// The mock first; the project's own provider when the prompts look right.
const gate = createGate({ twin, codes: vault.codes, exits: vault.exits, provider: createMockProvider(), config });
await twin.start();

// In the project's route: the ids come from the project's own search.
const { answer, prompt } = await gate.ask(question, { notes: ids });
```

When a note is deleted, the project calls `twin.noteDeleted(id)`. The twin protects all existing notes in the background, then only the new or changed ones: `twin.start()` returns after the first refresh, and `await twin.runJob()` waits for the round when needed. A note that cannot be protected (too long for the recognizer, too slow) is skipped, logged and tried again at every round: it never goes out.

`gate.ask` throws `GateClosedError` when a service is down and nothing can leave; any other error means that only that question failed. Both leave a record in the register.

To change the vault key, stop the service and run `rotateVaultKey({ path, key, newKey, config })`: codes keep their numbers and values, and the job makes every pair again. Records of the register older than `exitRetention` (24 hours by default) are deleted by themselves; `vault.exits.prune(before)` deletes them earlier.

Other languages reach the sidecar over HTTP, which returns the answer and the protected prompt. `clients/ask.py` shows the call from Python:

```bash
DEMO_URL=http://localhost:3000 python3 examples/demo/clients/ask.py "Who paid by IBAN?"
```

## Reset

Stop the demo first: it keeps both databases open, and sees the changes only at the next start.

`npm run seed -w @shellonback/pii-twin-demo` rebuilds the project database (`project.sqlite`) from `data.json`. The vault stays: codes, pairs and register are kept. A changed note gets its new pair as soon as a question uses it, since the gate checks the text of each note before sending.

To see the vault filled again from scratch, delete it too (`rm examples/demo/vault.sqlite*`): at the next start the demo protects every note again and the register starts empty.

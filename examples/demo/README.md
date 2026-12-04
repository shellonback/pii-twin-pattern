# PII Twin demo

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
   docker run --rm -p 8000:8000 -v pii-twin-models:/models \
     -v "$PWD/recognizer/models.yaml:/config/models.yaml:ro" pii-twin-recognizer
   ```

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

## The page

- **Ask**: write a question or pick one of the examples; the right side shows the protected prompt (codes in blue, labels in orange) and the record of the exit register.
- **Notes**: the original notes of the test set, as the project stores them.
- **Codes**: the code table of the vault, values in clear (only on this machine).
- **Pairs**: the protected twin of each note.
- **Register**: every passage through the gate, successful or not, with counts and codes only.

The examples come from `questions` in `data.json`: each says which case it shows (`case`, on hover), what must not appear in clear in the prompt (`hidden`) and what must stay (`kept`).

Stop the recognizer and ask again: the gate closes, nothing is sent and the register shows the error.

## Using it from a project

- **Node**: a Node project uses the library directly, as `server.ts` does: vault, recognizer, adapter, twin and gate, then `gate.ask` and `gate.reveal` in its own route.
- **Other languages**: the sidecar answers over HTTP with the protected prompt and the answer. `clients/ask.py` shows the call from Python:

  ```bash
  DEMO_URL=http://localhost:3000 python3 examples/demo/clients/ask.py "Who paid by IBAN?"
  ```

## Reset

`npm run seed -w @shellonback/pii-twin-demo` rebuilds the project database from `data.json`. Delete `vault.sqlite` to start the vault from scratch.

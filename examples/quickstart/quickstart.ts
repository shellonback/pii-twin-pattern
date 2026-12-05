// PII Twin in one script: two synthetic documents, their twins, the prompt that leaves and a blocked send.
// No Docker, no API key, no network: the recognizer and the AI service are small stand-ins defined below,
// while pairs, codes, vault and gate are the real library. Every name, address and number is invented.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createGate,
  createMockProvider,
  createTwin,
  defineConfig,
  GateClosedError,
  openVault,
  RecognizerError,
  type Finding,
  type KnownName,
  type NameSource,
  type Note,
  type NoteSource,
  type Recognizer,
} from "@shellonback/pii-twin";

// ---------------------------------------------------------------------------------------------------------
// The project: two documents and a registry of known names. In a real project these are its own tables.
// ---------------------------------------------------------------------------------------------------------

const documents = new Map<string, Note>([
  ["doc-1", {
    id: "doc-1",
    updatedAt: "2026-12-01T09:00:00.000Z",
    text: "Meeting notes. Emma Clarke of Bluefin Logistics Ltd approved the renewal for 2027. Send the contract to emma.clarke@bluefin.example.",
  }],
  ["doc-2", {
    id: "doc-2",
    updatedAt: "2026-12-02T09:00:00.000Z",
    text: "Support ticket. Bluefin Logistics reported a late delivery. Emma Clarke asked for a call back on +44 20 7946 0958.",
  }],
]);

const registry: KnownName[] = [
  { value: "Emma Clarke", type: "PERSON" },
  { value: "Bluefin Logistics Ltd", type: "COMPANY" },
];

const notes: NoteSource = {
  async get(id) {
    return documents.get(id);
  },
  // Documents after the cursor (updatedAt, id), oldest first.
  async changedSince(cursor, limit) {
    const key = (note: Note) => `${note.updatedAt}\u0000${note.id}`;
    const batch = [...documents.values()].sort((a, b) => (key(a) < key(b) ? -1 : 1)).filter((note) => cursor === undefined || key(note) > cursor).slice(0, limit);
    const last = batch.at(-1);
    return { notes: batch, cursor: last ? key(last) : cursor };
  },
};

const names: NameSource = {
  async names() {
    return registry;
  },
  async allowList() {
    return [];
  },
};

// ---------------------------------------------------------------------------------------------------------
// Stand-in recognizer: two regular expressions for emails and phone numbers, and a switch to take it down.
// It has no NER model: here people and companies are found because they are in the registry.
// The full demo (examples/demo) uses the reference recognizer, with NER models and Presidio patterns.
// ---------------------------------------------------------------------------------------------------------

const SOURCE = "recognizer:quickstart-patterns";
const PATTERNS: { type: string; regex: RegExp }[] = [
  { type: "EMAIL", regex: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g },
  { type: "PHONE", regex: /\+\d[\d ]{7,}\d/g },
];
const switches = { down: false };

const recognizer: Recognizer = {
  async analyze(text) {
    if (switches.down) throw new RecognizerError("unreachable", "Recognizer unreachable");
    const findings: Finding[] = [];
    for (const { type, regex } of PATTERNS) {
      for (const match of text.matchAll(regex)) findings.push({ start: match.index, end: match.index + match[0].length, type, score: 0.9, source: SOURCE });
    }
    return { version: "quickstart-1", recognizers: { [SOURCE]: PATTERNS.map((pattern) => pattern.type) }, findings };
  },
  async version() {
    if (switches.down) throw new RecognizerError("unreachable", "Recognizer unreachable");
    return "quickstart-1";
  },
};

// ---------------------------------------------------------------------------------------------------------
// Stand-in AI service: it records what it receives and answers with the codes it saw, as a model would.
// ---------------------------------------------------------------------------------------------------------

const received: string[] = [];
const provider = createMockProvider({
  answer(prompt) {
    received.push(prompt);
    const person = /\[\[PERSON_\d+\]\]/.exec(prompt)?.[0] ?? "Someone";
    const company = /\[\[COMPANY_\d+\]\]/.exec(prompt)?.[0] ?? "a company";
    return `${person} of ${company} approved the renewal. Send the contract to [EMAIL] and call back on [PHONE].`;
  },
});

// ---------------------------------------------------------------------------------------------------------
// The library: vault (encrypted code map, pairs, register), twin (makes and refreshes pairs), gate (the exit).
// ---------------------------------------------------------------------------------------------------------

const quiet = { info() {}, warn() {}, error() {} };
const config = defineConfig();
// In memory with a throw-away key, so the script leaves nothing behind. A project uses a file and its own key.
const vault = openVault({ path: ":memory:", key: randomBytes(32), config });
const twin = createTwin({ config, vault, recognizer, notes, names, logger: quiet });
const gate = createGate({
  twin,
  codes: vault.codes,
  exits: vault.exits,
  provider,
  config,
  instructions: "Answer from the documents.",
  logger: quiet,
  // The gate tries to reopen every 60 s by default; a quarter of a second keeps the script short.
  retry: { every: 250 },
});

const title = (text: string) => console.log(`\n${"─".repeat(78)}\n${text}\n${"─".repeat(78)}`);
const show = (label: string, text: string) => console.log(`${label.padEnd(9)} ${text}`);

try {
  title("1. The originals: they stay in the project");
  for (const note of documents.values()) show(note.id, note.text);

  title("2. The twins: made once when a document comes in, saved next to it");
  const report = await twin.runJob();
  for (const id of documents.keys()) {
    const pair = (await vault.pairs.get(id))!;
    show(id, pair.text);
    show("", `hash ${pair.sourceHash.slice(0, 12)}…  recognizer ${pair.versions.recognizer}  config ${pair.versions.config}`);
  }
  console.log(`\nJob round: ${report.protected} twins made.`);
  const [first, second] = [(await vault.pairs.get("doc-1"))!, (await vault.pairs.get("doc-2"))!];
  for (const code of ["[[PERSON_1]]", "[[COMPANY_1]]"]) {
    assert.ok(first.text.includes(code) && second.text.includes(code), `${code} must be in both twins`);
  }
  assert.ok(first.text.includes("[EMAIL]") && second.text.includes("[PHONE]"));
  console.log("Same person, same code in both twins; the company too, with or without \"Ltd\".");

  title("3. The code map: encrypted in the vault, read here with the project's key");
  for (const entry of (await vault.codes.list()).reverse()) show(`[[${entry.code}]]`, entry.value);
  console.log("\nThe email and the phone number have no entry: a label cannot be turned back.");

  title("4. A question: this is the whole text the AI service receives");
  const question = "What did Emma Clarke agree, and how do I reach her?";
  show("asked", question);
  const sent = await gate.ask(question, { notes: ["doc-1", "doc-2"] });
  console.log(`\n${sent.prompt}\n`);
  for (const clear of ["Emma", "Clarke", "Bluefin", "emma.clarke@bluefin.example", "7946"]) {
    assert.ok(!sent.prompt.includes(clear), `"${clear}" must not leave`);
  }
  assert.equal(received.at(-1), sent.prompt);
  const record = (await vault.exits.get(sent.exit))!;
  show("register", `${record.status}, ${JSON.stringify(record.counts)}, prompt fingerprint ${record.promptHash!.slice(0, 12)}…`);

  title("5. The answer: codes turn back into names, labels stay labels");
  const raw = await provider.complete(sent.prompt);
  received.pop();
  show("service", raw);
  show("user", sent.answer);
  assert.ok(sent.answer.includes("Emma Clarke of Bluefin Logistics Ltd"));
  assert.ok(sent.answer.includes("[EMAIL]") && sent.answer.includes("[PHONE]"));

  title("6. A blocked send: doc-2 changes while the recognizer is down");
  const before = (await vault.pairs.get("doc-2"))!;
  documents.set("doc-2", {
    id: "doc-2",
    updatedAt: "2026-12-03T09:00:00.000Z",
    text: `${documents.get("doc-2")!.text} Her assistant Noah Reed wrote from noah.reed@bluefin.example.`,
  });
  registry.push({ value: "Noah Reed", type: "PERSON" });
  switches.down = true;
  const sendings = received.length;
  try {
    await gate.ask("Who wrote about the late delivery?", { notes: ["doc-2"] });
    assert.fail("The gate must close");
  } catch (error) {
    assert.ok(error instanceof GateClosedError, String(error));
    show("blocked", error.message);
  }
  assert.equal(received.length, sendings);
  const [refused] = await vault.exits.list({ limit: 1 });
  show("register", `${refused!.status}, stage "${refused!.stage}", reason "${refused!.reason}"`);
  show("service", `received nothing (${received.length} prompt in total, the one of step 4)`);

  title("7. The recognizer is back: the gate reopens and the changed document gets a new twin");
  switches.down = false;
  for (let waited = 0; !gate.status().open && waited < 5000; waited += 50) await sleep(50);
  assert.ok(gate.status().open, "The gate must reopen");
  const again = await gate.ask("Who wrote about the late delivery?", { notes: ["doc-2"] });
  const after = (await vault.pairs.get("doc-2"))!;
  assert.notEqual(after.sourceHash, before.sourceHash);
  show("doc-2", after.text);
  show("", `hash ${before.sourceHash.slice(0, 12)}… → ${after.sourceHash.slice(0, 12)}…: the old twin no longer matched, so it was made again before sending`);
  assert.ok(!again.prompt.includes("Noah") && !again.prompt.includes("noah.reed"));
  assert.ok(after.text.includes("[[PERSON_1]]") && after.text.includes("[[PERSON_2]]"));
  console.log("\nEmma Clarke kept her code; the new person got the next one.");

  console.log("\nAll checks passed.");
} finally {
  gate.close();
  await twin.stop();
  vault.close();
}

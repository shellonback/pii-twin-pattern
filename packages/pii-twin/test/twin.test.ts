import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { defineConfig } from "../src/config.ts";
import type { NameSource, NoteSource, Recognizer } from "../src/contracts.ts";
import { RecognizerError } from "../src/recognizer.ts";
import { createTwin, type Logger, type Schedule } from "../src/twin.ts";
import type { Finding, KnownName, Note } from "../src/types.ts";
import { openVault, type Vault } from "../src/vault.ts";

const MODEL = "recognizer:example/ner";

/** Project notes in memory: every change gets the next sequence number, used as cursor. */
function memoryNotes(initial: Record<string, string> = {}) {
  const rows = new Map<string, Note & { seq: number }>();
  let seq = 0;
  const source: NoteSource = {
    async get(id) {
      const row = rows.get(id);
      return row && { id: row.id, text: row.text, updatedAt: row.updatedAt };
    },
    async changedSince(cursor, limit) {
      const after = cursor === undefined ? 0 : Number(cursor);
      const changed = [...rows.values()].filter((row) => row.seq > after).sort((a, b) => a.seq - b.seq).slice(0, limit);
      const notes = changed.map(({ id, text, updatedAt }) => ({ id, text, updatedAt }));
      return { notes, cursor: changed.length > 0 ? String(changed.at(-1)!.seq) : cursor };
    },
  };
  const put = (id: string, text: string) => rows.set(id, { id, text, updatedAt: new Date().toISOString(), seq: ++seq });
  for (const [id, text] of Object.entries(initial)) put(id, text);
  return { source, put, remove: (id: string) => rows.delete(id) };
}

/** Project registry in memory. */
function memoryNames(names: KnownName[] = [], allowList: string[] = []) {
  const state = { names, allowList };
  const source: NameSource = { names: async () => state.names, allowList: async () => state.allowList };
  return { source, state };
}

/** A model that finds fixed pieces of text; it can go down or change version. */
function fakeRecognizer(pieces: { piece: string; type: string; score: number }[]) {
  const control = { version: "rec-v1", down: false, calls: 0 };
  const recognizer: Recognizer = {
    async analyze(text) {
      control.calls++;
      if (control.down) throw new RecognizerError("unreachable", "Recognizer unreachable");
      const findings: Finding[] = [];
      for (const { piece, type, score } of pieces) {
        for (let at = text.indexOf(piece); at !== -1; at = text.indexOf(piece, at + 1)) {
          findings.push({ start: at, end: at + piece.length, type, score, source: MODEL });
        }
      }
      return { version: control.version, recognizers: { [MODEL]: ["PERSON", "COMPANY"] }, findings };
    },
    async version() {
      if (control.down) throw new RecognizerError("unreachable", "Recognizer unreachable");
      return control.version;
    },
  };
  return { recognizer, control };
}

/** Collects log lines, to check what they say and that no value is there. */
function memoryLogger() {
  const lines: string[] = [];
  const logger: Logger = { info: (m) => lines.push(m), warn: (m) => lines.push(m), error: (m) => lines.push(m) };
  return { logger, lines };
}

const PIECES = [
  { piece: "Emma Clarke", type: "PERSON", score: 0.95 },
  { piece: "Noah Fischer", type: "PERSON", score: 0.9 },
];

function setup(options: { notes?: Record<string, string>; names?: KnownName[]; allowList?: string[]; vault?: Vault; schedule?: Partial<Schedule> } = {}) {
  const config = defineConfig();
  const vault = options.vault ?? openVault({ path: ":memory:", key: randomBytes(32), config });
  const notes = memoryNotes(options.notes);
  const names = memoryNames(options.names, options.allowList);
  const fake = fakeRecognizer(PIECES);
  const log = memoryLogger();
  const twin = createTwin({ config, vault, recognizer: fake.recognizer, notes: notes.source, names: names.source, logger: log.logger, schedule: options.schedule ?? {} });
  return { twin, vault, notes, names, control: fake.control, lines: log.lines };
}

const NOTES = {
  "n1": "Call Emma Clarke of Bluefin Logistics Ltd",
  "n2": "Order shipped on time",
};

test("start refreshes, protects the notes changed while stopped and remembers new names", async () => {
  const { twin, vault } = setup({ notes: NOTES, names: [{ value: "Bluefin Logistics Ltd", type: "COMPANY" }] });
  assert.equal(twin.ready(), false);
  await twin.start();
  await twin.stop();
  assert.equal(twin.ready(), true);
  assert.equal((await vault.pairs.get("n1"))?.text, "Call [[PERSON_1]] of [[COMPANY_1]]");
  assert.equal((await vault.pairs.get("n2"))?.text, "Order shipped on time");
  assert.deepEqual(await vault.remembered.list(), [{ value: "Emma Clarke", type: "PERSON" }]);
  assert.deepEqual((await vault.pairs.get("n1"))?.versions, twin.versions());
});

test("a remembered name is found by the dictionary in later texts", async () => {
  const { twin } = setup({ notes: NOTES });
  await twin.refresh();
  await twin.runJob();
  // The patterns mode runs no model: only the dictionary can know Emma now.
  assert.equal((await twin.protect("Ask Emma Clarke", { mode: "patterns" })).text, "Ask [[PERSON_1]]");
});

test("a second round finds nothing to do, also after a restart", async () => {
  const config = defineConfig();
  const vault = openVault({ path: ":memory:", key: randomBytes(32), config });
  const first = setup({ notes: NOTES, vault });
  await first.twin.refresh();
  assert.equal((await first.twin.runJob()).protected, 2);
  assert.deepEqual(await first.twin.runJob(), { protected: 0, regenerated: 0, deleted: 0, unchanged: 0 });
  // Same vault, new service: the saved cursor skips the notes already read.
  const second = setup({ notes: NOTES, vault });
  await second.twin.refresh();
  assert.equal((await second.twin.runJob()).protected, 0);
});

test("a changed note gets a new pair", async () => {
  const { twin, vault, notes } = setup({ notes: NOTES });
  await twin.refresh();
  await twin.runJob();
  notes.put("n2", "Order shipped to Noah Fischer");
  assert.equal((await twin.runJob()).protected, 1);
  assert.equal((await vault.pairs.get("n2"))?.text, "Order shipped to [[PERSON_2]]");
});

test("each round empties the queue in batches", async () => {
  const many = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`n${i}`, `Note ${i} for Emma Clarke`]));
  const { twin } = setup({ notes: many, schedule: { batchSize: 3 } });
  await twin.refresh();
  assert.equal((await twin.runJob()).protected, 7);
});

test("if the recognizer goes down the cursor stays, and the next round resumes", async () => {
  const { twin, vault, control } = setup({ notes: NOTES });
  await twin.refresh();
  control.down = true;
  await assert.rejects(twin.runJob(), RecognizerError);
  assert.equal(await vault.cursor.get(), undefined);
  control.down = false;
  assert.equal((await twin.runJob()).protected, 2);
  assert.equal(await vault.codes.valueOf("PERSON_1"), "Emma Clarke");
  assert.equal(await vault.codes.valueOf("PERSON_2"), undefined);
});

test("a new recognizer version regenerates the old pairs", async () => {
  const { twin, vault, control } = setup({ notes: NOTES });
  await twin.refresh();
  await twin.runJob();
  control.version = "rec-v2";
  await twin.refresh();
  assert.equal((await twin.runJob()).regenerated, 2);
  assert.equal((await vault.pairs.get("n1"))?.versions.recognizer, "rec-v2");
});

test("block: a name in the allow list loses its code, then unblock gives a new number", async () => {
  const { twin, vault, names } = setup({ notes: NOTES });
  await twin.refresh();
  await twin.runJob();
  const before = twin.versions();

  names.state.allowList = ["Emma Clarke"];
  await twin.refresh();
  assert.notDeepEqual(twin.versions(), before);
  assert.equal(await vault.codes.valueOf("PERSON_1"), undefined);
  assert.deepEqual(await vault.remembered.list(), []);
  await twin.runJob();
  assert.equal((await vault.pairs.get("n1"))?.text, "Call Emma Clarke of Bluefin Logistics Ltd");

  names.state.allowList = [];
  await twin.refresh();
  await twin.runJob();
  // Numbers are never given again: the old code cannot point to the name by mistake.
  assert.equal((await vault.pairs.get("n1"))?.text, "Call [[PERSON_2]] of Bluefin Logistics Ltd");
});

test("pair() never gives an old pair: it regenerates it first", async () => {
  const { twin, vault, notes, control } = setup({ notes: NOTES });
  await twin.refresh();
  await twin.runJob();
  control.version = "rec-v2";
  await twin.refresh();
  assert.equal((await twin.pair("n1"))?.versions.recognizer, "rec-v2");
  notes.put("n2", "Ask Noah Fischer");
  assert.equal((await twin.pair("n2"))?.text, "Ask [[PERSON_2]]");
  notes.remove("n2");
  assert.equal(await twin.pair("n2"), undefined);
  assert.equal(await vault.pairs.get("n2"), undefined);
});

test("a fresh pair does not call the recognizer", async () => {
  const { twin, control } = setup({ notes: NOTES });
  await twin.refresh();
  await twin.runJob();
  control.down = true;
  assert.equal((await twin.pair("n1"))?.text, "Call [[PERSON_1]] of Bluefin Logistics Ltd");
});

test("deleted notes lose their pair, also without noteDeleted()", async () => {
  const { twin, vault, notes, control } = setup({ notes: NOTES });
  await twin.refresh();
  await twin.runJob();
  notes.remove("n1");
  await twin.noteDeleted("n1");
  assert.equal(await vault.pairs.get("n1"), undefined);
  // Safety net: deleted in the project without telling the library.
  notes.remove("n2");
  control.version = "rec-v2";
  await twin.refresh();
  assert.equal((await twin.runJob()).deleted, 1);
  assert.equal(await vault.pairs.get("n2"), undefined);
});

test("one round at a time", async () => {
  const { twin, control } = setup({ notes: NOTES });
  await twin.refresh();
  const [a, b] = [twin.runJob(), twin.runJob()];
  assert.equal(a, b);
  await a;
  assert.equal(control.calls, 2);
});

test("before the first refresh nothing is protected", async () => {
  const { twin, control } = setup({ notes: NOTES });
  control.down = true;
  await twin.start();
  await twin.stop();
  assert.equal(twin.ready(), false);
  await assert.rejects(twin.protect("Call Emma Clarke"), /not ready/);
});

test("logs carry counts and reasons, never values", async () => {
  const { twin, lines, control, notes } = setup({ notes: NOTES });
  await twin.start();
  await twin.stop();
  control.down = true;
  notes.put("n3", "Call Noah Fischer");
  await twin.start();
  await twin.stop();
  const text = lines.join("\n");
  assert.match(text, /Refreshed: \d+ names/);
  assert.match(text, /Job round: 2 protected/);
  assert.match(text, /failed: Recognizer unreachable/);
  assert.ok(!/Emma|Noah|Bluefin/.test(text));
});

test("wrong schedules are refused", () => {
  assert.throws(() => setup({ schedule: { batchSize: 0 } }), RangeError);
  assert.throws(() => setup({ schedule: { jobEvery: 1.5 } }), RangeError);
});

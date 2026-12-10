import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { defineConfig, type PiiTwinOptions } from "../src/config.ts";
import type { CodeStore, NoteSource, Provider, Recognizer } from "../src/contracts.ts";
import { VaultIntegrityError } from "../src/crypto.ts";
import { createGate, FinalCheckError, GateClosedError, type FinalCheck, type GateOptions, type GateRetry } from "../src/gate.ts";
import { createMockProvider, MOCK_ANSWER } from "../src/mock.ts";
import type { Protected } from "../src/protected.ts";
import { RecognizerError } from "../src/recognizer.ts";
import { createTwin, type Logger } from "../src/twin.ts";
import type { Finding, KnownName, Note } from "../src/types.ts";
import { openVault } from "../src/vault.ts";

const MODEL = "recognizer:example/ner";
const EMAIL = "recognizer:EmailRecognizer";

type Piece = { piece: string; type: string; score?: number };

/** Finds fixed pieces as whole words; it can go down, and records each call's options. */
function fakeRecognizer(pieces: Piece[]) {
  const control = { down: false, failOn: undefined as string | undefined, calls: [] as { mode: string | undefined; timeout: number | undefined }[] };
  const recognizer: Recognizer = {
    async analyze(text, options = {}) {
      control.calls.push({ mode: options.mode, timeout: options.timeout });
      if (control.down) throw new RecognizerError("unreachable", "Recognizer unreachable");
      if (control.failOn !== undefined && text.includes(control.failOn)) throw new RecognizerError("timeout", "Recognizer did not answer within 10000 ms");
      const findings: Finding[] = [];
      for (const { piece, type, score = 0.95 } of pieces) {
        const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${piece}(?![\\p{L}\\p{N}])`, "gu");
        const source = type === "EMAIL" ? EMAIL : MODEL;
        if (options.mode === "patterns" && source === MODEL) continue;
        for (const match of text.matchAll(pattern)) findings.push({ start: match.index, end: match.index + piece.length, type, score, source });
      }
      const recognizers = options.mode === "patterns" ? { [EMAIL]: ["EMAIL"] } : { [MODEL]: ["PERSON", "COMPANY"], [EMAIL]: ["EMAIL"] };
      return { version: "rec-v1", recognizers, findings };
    },
    async version() {
      if (control.down) throw new RecognizerError("unreachable", "Recognizer unreachable");
      return "rec-v1";
    },
  };
  return { recognizer, control };
}

/** A provider that records the prompt and answers with a function of it. */
function fakeProvider(answer: (prompt: string) => string = () => "OK") {
  const prompts: Protected[] = [];
  const provider: Provider = {
    name: "fake-ai",
    async complete(prompt) {
      prompts.push(prompt);
      return answer(prompt);
    },
  };
  return { provider, prompts };
}

function memoryLogger() {
  const lines: string[] = [];
  const logger: Logger = { info: (m) => lines.push(`info ${m}`), warn: (m) => lines.push(`warn ${m}`), error: (m) => lines.push(`error ${m}`) };
  return { logger, lines };
}

async function setup(
  t: TestContext,
  options: {
    pieces?: Piece[];
    notes?: Record<string, string>;
    names?: KnownName[];
    config?: PiiTwinOptions;
    answer?: (prompt: string) => string;
    instructions?: string;
    retry?: Partial<GateRetry>;
    codes?: (codes: CodeStore) => CodeStore;
    provider?: Provider;
    finalCheck?: FinalCheck;
  } = {},
) {
  const config = defineConfig(options.config);
  const vault = openVault({ path: ":memory:", key: randomBytes(32), config });
  const notes = new Map<string, Note>(Object.entries(options.notes ?? {}).map(([id, text]) => [id, { id, text, updatedAt: "" }]));
  const source: NoteSource = {
    get: async (id) => notes.get(id),
    changedSince: async (cursor) => (cursor ? { notes: [], cursor } : { notes: [...notes.values()], cursor: "1" }),
  };
  const fake = fakeRecognizer(options.pieces ?? []);
  const log = memoryLogger();
  const codes = options.codes ? options.codes(vault.codes) : vault.codes;
  const twin = createTwin({
    config, vault: { ...vault, codes }, recognizer: fake.recognizer, notes: source, logger: log.logger,
    names: { names: async () => options.names ?? [], allowList: async () => [] },
  });
  const provider = fakeProvider(options.answer);
  const gate = createGate({
    twin, codes, exits: vault.exits, provider: options.provider ?? provider.provider, config, logger: log.logger, retry: options.retry ?? {},
    ...(options.instructions ? { instructions: options.instructions } : {}),
    ...(options.finalCheck ? { finalCheck: options.finalCheck } : {}),
  });
  t.after(() => gate.close());
  await twin.refresh();
  await twin.runJob();
  return { gate, twin, vault, control: fake.control, prompts: provider.prompts, lines: log.lines };
}

const PEOPLE: Piece[] = [
  { piece: "Emma Clarke", type: "PERSON" },
  { piece: "Emma Stone", type: "PERSON" },
  { piece: "Liam Bluefin", type: "PERSON" },
  { piece: "Emma", type: "PERSON" },
  { piece: "Liam", type: "PERSON" },
  { piece: "Clarke", type: "PERSON" },
  { piece: "Harbor Freight", type: "COMPANY" },
  { piece: "emma@example.com", type: "EMAIL", score: 1 },
];

test("only codes and labels leave, and the answer comes back in clear", async (t) => {
  const { gate, prompts } = await setup(t, {
    pieces: PEOPLE,
    notes: { n1: "Emma Clarke asked for the contract, write to emma@example.com" },
    answer: () => "Send [[PERSON_1]] the contract by [EMAIL].",
  });
  const { answer, prompt } = await gate.ask("What does Emma Clarke need?", { notes: ["n1"] });
  assert.equal(answer, "Send Emma Clarke the contract by [EMAIL].");
  assert.equal(prompts[0], prompt);
  assert.ok(!/Emma|emma@/.test(prompt), prompt);
  assert.match(prompt, /Notes:\n\[1\] \[\[PERSON_1\]\] asked for the contract, write to \[EMAIL\]/);
  assert.match(prompt, /Question: What does \[\[PERSON_1\]\] need\?/);
});

test("with the mock provider the answer is fixed and the prompt shows what would leave", async (t) => {
  const { gate } = await setup(t, { pieces: PEOPLE, notes: { n1: "Emma Clarke met Liam Bluefin, write to emma@example.com" }, provider: createMockProvider() });
  const { answer, prompt } = await gate.ask("What did they agree?", { notes: ["n1"] });
  assert.equal(answer, MOCK_ANSWER);
  assert.ok(!/Emma|Liam|emma@/.test(prompt), prompt);
  assert.match(prompt, /\[1\] \[\[PERSON_1\]\] met \[\[PERSON_2\]\], write to \[EMAIL\]/);
});

test("the question runs the models with its own timeout, the final check only the patterns", async (t) => {
  const { gate, control } = await setup(t, { pieces: PEOPLE });
  control.calls.length = 0;
  await gate.ask("Did Harbor Freight pay?");
  assert.deepEqual(control.calls, [{ mode: "full", timeout: 10_000 }, { mode: "patterns", timeout: undefined }]);
});

test("a company new in the question is coded and remembered", async (t) => {
  const { gate, vault, prompts } = await setup(t, { pieces: PEOPLE });
  await gate.ask("What certification does Harbor Freight have?");
  assert.match(prompts[0]!, /Question: What certification does \[\[COMPANY_1\]\] have\?/);
  assert.deepEqual(await vault.remembered.list(), [{ value: "Harbor Freight", type: "COMPANY" }]);
});

test("the legend links a one-word name to the only matching person", async (t) => {
  const { gate, prompts } = await setup(t, {
    pieces: PEOPLE,
    notes: { n1: "Emma Clarke wants details. Send Emma the document, then when Emma calls send the contract." },
  });
  await gate.ask("Did we send it?", { notes: ["n1"] });
  assert.match(prompts[0]!, /\[\[PERSON_1\]\] wants details\. Send \[\[NAME_1\]\] the document, then when \[\[NAME_1\]\] calls/);
  assert.match(prompts[0]!, /Possible links between codes:\n\[\[NAME_1\]\] may refer to \[\[PERSON_1\]\]\.$/);
});

test("each name is linked on its own, and several people are all listed", async (t) => {
  const { gate, prompts } = await setup(t, {
    pieces: PEOPLE,
    notes: {
      n1: "Emma and Liam are back. Emma Clarke called at 12:30, Liam Bluefin at 13:00.",
      n2: "Emma Stone asked for a quote.",
    },
  });
  await gate.ask("Who called first?", { notes: ["n1"] });
  assert.match(prompts[0]!, /\[\[NAME_1\]\] may refer to \[\[PERSON_1\]\]\.\n\[\[NAME_2\]\] may refer to \[\[PERSON_2\]\]\./);
  await gate.ask("Who asked?", { notes: ["n1", "n2"] });
  assert.match(prompts[1]!, /\[\[NAME_1\]\] may refer to \[\[PERSON_1\]\] or \[\[PERSON_3\]\]\./);
});

test("a surname links too, a name never links to a company, and a one-word registry person links", async (t) => {
  const { gate, prompts } = await setup(t, {
    pieces: [...PEOPLE, { piece: "Bluefin Logistics", type: "COMPANY" }],
    names: [{ value: "Liam", type: "PERSON" }],
    notes: { n1: "Clarke called. Emma Clarke works with Bluefin Logistics. Liam Bluefin and Liam met." },
  });
  await gate.ask("Summary?", { notes: ["n1"] });
  const legend = prompts[0]!.split("Possible links between codes:\n")[1]!;
  // "Liam" is a PERSON from the registry: it may still be "Liam Bluefin".
  assert.deepEqual(legend.split("\n").sort(), ["[[NAME_1]] may refer to [[PERSON_1]].", "[[PERSON_3]] may refer to [[PERSON_2]]."]);
});

test("no legend when no person matches", async (t) => {
  const { gate, prompts } = await setup(t, { pieces: PEOPLE, notes: { n1: "Emma called." } });
  await gate.ask("Who called?", { notes: ["n1"] });
  assert.ok(!prompts[0]!.includes("Possible links"));
});

test("deformed codes are put back; unknown ones and codes not sent stay as written", async (t) => {
  const { gate, vault } = await setup(t, {
    pieces: PEOPLE,
    notes: { n1: "Emma Clarke called." },
    answer: () => "[PERSON 1], [[ person-1 ]], [PERSON1], PERSON_1, [[PERSON_99]], [[PERSON_2]], [EMAIL]",
  });
  // PERSON_2 exists in the vault but is not in this prompt.
  await vault.codes.codeFor("PERSON", "Noah Fischer");
  const { answer } = await gate.ask("Who called?", { notes: ["n1"] });
  assert.equal(answer, "Emma Clarke, Emma Clarke, Emma Clarke, Emma Clarke, [[PERSON_99]], [[PERSON_2]], [EMAIL]");
});

test("a bare code already written in the prompt is plain text", async (t) => {
  const { gate } = await setup(t, {
    pieces: PEOPLE,
    notes: { n1: "Ticket from user PERSON_1 about Emma Clarke." },
    answer: () => "PERSON_1 opened it for [[PERSON_1]].",
  });
  const { answer, prompt } = await gate.ask("Who opened it?", { notes: ["n1"] });
  assert.match(prompt, /user PERSON_1 about \[\[PERSON_1\]\]/);
  assert.equal(answer, "PERSON_1 opened it for Emma Clarke.");
});

test("the final check covers known names in the instructions", async (t) => {
  const { gate, prompts, lines, vault } = await setup(t, {
    names: [{ value: "Bluefin Logistics Ltd", type: "COMPANY" }],
    instructions: "You answer for the staff of Bluefin Logistics Ltd.",
  });
  const { exit } = await gate.ask("Any news?");
  assert.match(prompts[0]!, /^You answer for the staff of \[\[COMPANY_1\]\]\./);
  assert.ok(lines.some((line) => line.includes("Final check covered 1 more values")));
  assert.deepEqual((await vault.exits.get(exit))?.checked, { COMPANY: 1 });
});

test("with finalCheck block, a value the final check finds stops the sending, and the gate stays open", async (t) => {
  const { gate, prompts, vault } = await setup(t, {
    names: [{ value: "Bluefin Logistics Ltd", type: "COMPANY" }],
    instructions: "You answer for the staff of Bluefin Logistics Ltd.",
    finalCheck: "block",
  });
  await assert.rejects(gate.ask("Any news?"), (error: unknown) => error instanceof FinalCheckError && error.checked.COMPANY === 1);
  assert.equal(prompts.length, 0);
  const [record] = await vault.exits.list({ limit: 1 });
  assert.deepEqual([record?.status, record?.stage, record?.checked], ["error", "check", { COMPANY: 1 }]);
  assert.match((await vault.exits.prompt(record!.id)) ?? "", /\[\[COMPANY_1\]\]/);
  assert.equal(gate.status().open, true);
});

test("with finalCheck block, a prompt already protected leaves as usual", async (t) => {
  const { gate, prompts, vault } = await setup(t, { pieces: PEOPLE, notes: { n1: "Emma Clarke called." }, finalCheck: "block" });
  const { exit } = await gate.ask("Who called?", { notes: ["n1"] });
  assert.equal(prompts.length, 1);
  assert.deepEqual((await vault.exits.get(exit))?.checked, {});
  assert.throws(() => createGate({ ...({} as GateOptions), finalCheck: "warn" as never }), /Invalid finalCheck/);
});

test("missing notes are skipped", async (t) => {
  const { gate, prompts } = await setup(t, { pieces: PEOPLE, notes: { n1: "Emma Clarke called." } });
  await gate.ask("Who?", { notes: ["gone", "n1"] });
  assert.match(prompts[0]!, /Notes:\n\[1\] \[\[PERSON_1\]\] called\./);
});

test("recognizer down: the gate closes, refuses at once, retries and reopens", async (t) => {
  const { gate, control, prompts, lines } = await setup(t, { pieces: PEOPLE, retry: { every: 20, warnAfter: 2 } });
  control.down = true;
  await assert.rejects(gate.ask("Did Emma Clarke call?"), GateClosedError);
  assert.deepEqual(prompts, []);
  const calls = control.calls.length;
  await assert.rejects(gate.ask("Again?"), /gate is closed: Recognizer unreachable/);
  assert.equal(control.calls.length, calls);
  assert.equal(gate.status().open, false);
  assert.equal(gate.status().retrying, true);

  await sleep(70);
  assert.ok(gate.status().failures >= 2);
  assert.ok(lines.some((line) => line.startsWith("error Gate still closed after 2 attempts")));
  control.down = false;
  await sleep(40);
  assert.deepEqual(gate.status(), { open: true, failures: 0, retrying: false });
  assert.equal((await gate.ask("Did Emma Clarke call?")).answer, "OK");
});

test("a value that cannot be decrypted closes the gate with no retries", async (t) => {
  let broken = false;
  const { gate, control } = await setup(t, {
    pieces: PEOPLE,
    retry: { every: 20 },
    codes: (codes) => ({
      ...codes,
      valueOf: async (code) => {
        if (broken) throw new VaultIntegrityError();
        return codes.valueOf(code);
      },
    }),
  });
  broken = true;
  await assert.rejects(gate.ask("Did Emma Clarke call?"), GateClosedError);
  assert.equal(gate.status().retrying, false);
  broken = false;
  const calls = control.calls.length;
  await sleep(60);
  assert.equal(gate.status().open, false);
  assert.equal(control.calls.length, calls);
});

test("a failing AI service does not close the gate", async (t) => {
  const { gate } = await setup(t, { answer: () => { throw new Error("Service unavailable"); } });
  await assert.rejects(gate.ask("Hi"), /Service unavailable/);
  assert.equal(gate.status().open, true);
});

test("before the first refresh the gate is closed, and the first question tries one", async (t) => {
  const config = defineConfig();
  const vault = openVault({ path: ":memory:", key: randomBytes(32), config });
  const { recognizer } = fakeRecognizer([]);
  const twin = createTwin({
    config, vault, recognizer, logger: memoryLogger().logger,
    notes: { get: async () => undefined, changedSince: async (cursor) => ({ notes: [], cursor }) },
    names: { names: async () => [], allowList: async () => [] },
  });
  const gate = createGate({ twin, codes: vault.codes, exits: vault.exits, provider: fakeProvider().provider, config, logger: memoryLogger().logger, retry: { every: 20 } });
  t.after(() => gate.close());
  assert.equal(gate.status().open, false);
  // The first question tries a refresh at once.
  assert.equal((await gate.ask("Hi")).answer, "OK");
  assert.equal(gate.status().open, true);
});

test("a recognizer down before the first refresh closes the gate with the real reason", async (t) => {
  const config = defineConfig();
  const vault = openVault({ path: ":memory:", key: randomBytes(32), config });
  const fake = fakeRecognizer([]);
  fake.control.down = true;
  const twin = createTwin({
    config, vault, recognizer: fake.recognizer, logger: memoryLogger().logger,
    notes: { get: async () => undefined, changedSince: async (cursor) => ({ notes: [], cursor }) },
    names: { names: async () => [], allowList: async () => [] },
  });
  const gate = createGate({ twin, codes: vault.codes, exits: vault.exits, provider: fakeProvider().provider, config, logger: memoryLogger().logger, retry: { every: 20 } });
  t.after(() => gate.close());
  await assert.rejects(gate.ask("Hi"), /gate is closed: Recognizer unreachable/);
  fake.control.down = false;
  await sleep(40);
  assert.equal(gate.status().open, true);
});

test("logs never carry values", async (t) => {
  const { gate, control, lines } = await setup(t, { pieces: PEOPLE, notes: { n1: "Emma Clarke called." }, retry: { every: 20 } });
  await gate.ask("Did Emma Clarke call?", { notes: ["n1"] });
  control.down = true;
  await gate.ask("Did Emma Clarke call?").catch(() => undefined);
  await sleep(30);
  assert.ok(!lines.some((line) => /Emma/.test(line)), lines.join("\n"));
});

test("a successful sending leaves numbers, codes and a fingerprint in the register, never values", async (t) => {
  const { gate, vault } = await setup(t, {
    pieces: PEOPLE,
    notes: { n1: "Emma Clarke called from emma@example.com. Ticket by user PERSON_1." },
  });
  const { exit } = await gate.ask("Did Emma call back?", { notes: ["n1"] });
  const record = await vault.exits.get(exit);
  assert.equal(record?.status, "success");
  assert.deepEqual(record?.counts, { PERSON: 1, EMAIL: 1, NAME: 1 });
  assert.deepEqual(record?.labels, { EMAIL: 1 });
  assert.equal(record?.provider, "fake-ai");
  assert.deepEqual(record?.codes, ["PERSON_1", "NAME_1"]);
  // PERSON_1 is also plain text in the note: written bare in the answer, it stays as it is.
  assert.deepEqual(record?.bareCodes, ["NAME_1"]);
  assert.match(record!.promptHash!, /^[0-9a-f]{64}$/);
  assert.ok(!/Emma|emma@/.test(JSON.stringify(record)));
  // The prompt is read on request, protected as it left.
  const prompt = await vault.exits.prompt(exit);
  assert.ok(prompt?.includes("[[PERSON_1]]") && prompt.includes("[EMAIL]"));
  assert.ok(!/Emma|emma@/.test(prompt ?? ""));
});

test("failures are registered with their stage and reason; the prompt only when it was ready", async (t) => {
  const failing = { fail: false };
  const { gate, vault, control } = await setup(t, {
    pieces: PEOPLE,
    retry: { every: 1000 },
    answer: () => {
      if (failing.fail) throw new Error("Service unavailable");
      return "OK";
    },
  });
  failing.fail = true;
  await gate.ask("Did Emma Clarke call?").catch(() => undefined);
  failing.fail = false;
  control.down = true;
  await gate.ask("Did Emma Clarke call?").catch(() => undefined);
  await gate.ask("Did Emma Clarke call?").catch(() => undefined);
  const records = await vault.exits.list();
  assert.deepEqual(records.map((r) => [r.status, r.stage, r.reason]), [
    ["error", "closed", "Recognizer unreachable"],
    ["error", "protect", "Recognizer unreachable"],
    ["error", "provider", "Service unavailable"],
  ]);
  assert.ok(records.every((r) => r.promptHash === undefined && r.codes === undefined));
  // Refused by the AI service: the protected prompt stays, to see what was tried.
  assert.match((await vault.exits.prompt(records[2]!.id)) ?? "", /Question: Did \[\[PERSON_1\]\] call\?/);
  assert.equal(records[2]!.provider, "fake-ai");
  assert.equal(await vault.exits.prompt(records[1]!.id), undefined);
});

test("an answer that arrives later is revealed against the record of its sending", async (t) => {
  const { gate, vault } = await setup(t, { pieces: PEOPLE, notes: { n1: "Emma Clarke called." } });
  const { exit } = await gate.ask("Who called?", { notes: ["n1"] });
  await vault.codes.codeFor("PERSON", "Noah Fischer");
  assert.equal(await gate.reveal("Call [[PERSON_1]], not [[PERSON_2]].", exit), "Call Emma Clarke, not [[PERSON_2]].");
  await assert.rejects(gate.reveal("Call [[PERSON_1]]", "missing"), /No successful sending/);
});

test("a code typed in the question is plain text: never recorded, never revealed", async (t) => {
  const { gate, vault } = await setup(t, {
    pieces: PEOPLE,
    notes: { n1: "Emma Clarke is leaving the company." },
    answer: (prompt) => `You wrote: ${prompt.split("Question: ")[1]}`,
  });
  // PERSON_1 is in the vault, from a note this question does not use.
  const { answer, prompt, exit } = await gate.ask("Repeat [[PERSON_1]] and PERSON_1 for Harbor Freight");
  assert.match(prompt, /Repeat \[\[PERSON_1\]\] and PERSON_1 for \[\[COMPANY_1\]\]/);
  assert.equal(answer, "You wrote: Repeat [[PERSON_1]] and PERSON_1 for Harbor Freight");
  const record = await vault.exits.get(exit);
  assert.deepEqual(record?.codes, ["COMPANY_1"]);
  assert.deepEqual(record?.counts, { COMPANY: 1 });
  assert.equal(await gate.reveal("[[PERSON_1]]", exit), "[[PERSON_1]]");
});

test("a typed code is revealed only when the protection sent the same code", async (t) => {
  const { gate } = await setup(t, {
    pieces: PEOPLE,
    notes: { n1: "Emma Clarke called." },
    answer: () => "[[PERSON_1]] called.",
  });
  // The note in the prompt already shows this value to the user: nothing new is given away.
  assert.equal((await gate.ask("Who is [[PERSON_1]]?", { notes: ["n1"] })).answer, "Emma Clarke called.");
});

test("one question that cannot be protected fails alone: the gate stays open", async (t) => {
  const { gate, control, prompts, vault } = await setup(t, { pieces: PEOPLE });
  control.failOn = "very long";
  await assert.rejects(gate.ask("A very long question"), (error: unknown) => error instanceof RecognizerError && !(error instanceof GateClosedError));
  assert.deepEqual(prompts, []);
  assert.deepEqual(gate.status(), { open: true, failures: 0, retrying: false });
  const [last] = await vault.exits.list({ limit: 1 });
  assert.equal(last?.stage, "protect");
  assert.equal((await gate.ask("Did Emma Clarke call?")).answer, "OK");
});

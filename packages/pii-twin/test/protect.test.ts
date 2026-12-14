import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { defineConfig, type PiiTwinOptions } from "../src/config.ts";
import type { Recognizer } from "../src/contracts.ts";
import { buildDictionary } from "../src/dictionary.ts";
import { createProtector } from "../src/protect.ts";
import { RecognizerError } from "../src/recognizer.ts";
import type { AnalyzeMode, Finding, KnownName } from "../src/types.ts";
import { openVault } from "../src/vault.ts";

const MODEL = "recognizer:example/ner";
const SECOND = "recognizer:example/second-ner";
const EMAIL = "recognizer:EmailRecognizer";
const DECLARED = { [MODEL]: ["PERSON", "COMPANY", "LOCATION", "ADDRESS"], [EMAIL]: ["EMAIL"] };

/** A finding over the first occurrence of a piece of text. */
const at = (text: string, piece: string, type: string, score: number, source = MODEL): Finding => {
  const start = text.indexOf(piece);
  assert.ok(start >= 0, `"${piece}" is not in the text`);
  return { start, end: start + piece.length, type, score, source: source as Finding["source"] };
};

/** A recognizer that gives fixed findings and records the modes it was asked for. */
function fakeRecognizer(findings: Finding[], recognizers: Record<string, string[]> = DECLARED, rules: string[] = []) {
  const modes: AnalyzeMode[] = [];
  const recognizer: Recognizer = {
    async analyze(_text, { mode = "full" } = {}) {
      modes.push(mode);
      return { version: "rec-v1", recognizers, rules, findings };
    },
    async version() {
      return "rec-v1";
    },
  };
  return { recognizer, modes };
}

function setup(findings: Finding[], options: { names?: KnownName[]; config?: PiiTwinOptions; recognizers?: Record<string, string[]>; rules?: string[] } = {}) {
  const config = defineConfig(options.config);
  const vault = openVault({ path: ":memory:", key: randomBytes(32), config });
  const fake = fakeRecognizer(findings, options.recognizers, options.rules);
  const protector = createProtector({ config, dictionary: buildDictionary(options.names ?? [], config), recognizer: fake.recognizer, codes: vault.codes });
  return { protector, vault, modes: fake.modes };
}

test("codes names, labels other data and returns the version and the names to remember", async () => {
  const text = "Call Emma Clarke of Bluefin Logistics, emma@example.com";
  const { protector, vault } = setup(
    [at(text, "Emma Clarke", "PERSON", 0.95), at(text, "Bluefin Logistics", "COMPANY", 0.9), at(text, "emma@example.com", "EMAIL", 1, EMAIL)],
    { names: [{ value: "Bluefin Logistics Ltd", type: "COMPANY" }] },
  );
  const result = await protector.protect(text);
  assert.equal(result.text, "Call [[PERSON_1]] of [[COMPANY_1]], [EMAIL]");
  assert.equal(result.version, "rec-v1");
  // The company is already known: only the person is new.
  assert.deepEqual(result.remember, [{ value: "Emma Clarke", type: "PERSON" }]);
  assert.equal(await vault.codes.valueOf("COMPANY_1"), "Bluefin Logistics Ltd");
  for (const span of result.spans) assert.equal(result.text.slice(span.start, span.end), span.replacement);
  assert.deepEqual(result.spans.map((s) => [s.type, s.score]), [["PERSON", 0.95], ["COMPANY", 1], ["EMAIL", 1]]);
});

test("overlapping findings become one stretch, so no piece stays in clear", async () => {
  const text = "Met Emma Clarke at Bluefin Logistics Ltd today";
  const { protector } = setup(
    [at(text, "Emma Clarke", "PERSON", 0.9), at(text, "Bluefin Logis", "COMPANY", 0.9), at(text, "Logistics Ltd", "COMPANY", 0.85, SECOND)],
    { names: [{ value: "Emma", type: "PERSON" }], recognizers: { ...DECLARED, [SECOND]: ["COMPANY"] } },
  );
  const result = await protector.protect(text);
  assert.equal(result.text, "Met [[PERSON_1]] at [[COMPANY_1]] today");
  // The dictionary matched only "Emma": the code stands for the whole name found by the model.
  assert.deepEqual(result.remember, [{ value: "Emma Clarke", type: "PERSON" }, { value: "Bluefin Logistics Ltd", type: "COMPANY" }]);
});

test("a value coded once in a text is coded everywhere in it", async () => {
  const text = "Emma confirmed. Send Emma the contract.";
  const second = text.lastIndexOf("Emma");
  const { protector } = setup([at(text, "Emma", "PERSON", 0.95), { start: second, end: second + 4, type: "PERSON", score: 0.6, source: MODEL }]);
  assert.equal((await protector.protect(text)).text, "[[NAME_1]] confirmed. Send [[NAME_1]] the contract.");
});

test("findings that only touch stay separate", async () => {
  const text = "EmmaClarke";
  const { protector } = setup([at(text, "Emma", "PERSON", 0.9), at(text, "Clarke", "PERSON", 0.9)]);
  assert.equal((await protector.protect(text)).text, "[[NAME_1]][[NAME_2]]");
});

test("one word found as a person codes the name; only names of two words are remembered", async () => {
  const text = "Quote for Noah Fischer, sent by Noah. Ask Bluefin and Liam.";
  const alone = text.indexOf("Noah.");
  const { protector, vault } = setup(
    [
      at(text, "Noah Fischer", "PERSON", 0.95),
      { start: alone, end: alone + 4, type: "PERSON", score: 0.95, source: MODEL },
      at(text, "Bluefin", "COMPANY", 0.95),
    ],
    { names: [{ value: "Liam", type: "PERSON" }] },
  );
  const result = await protector.protect(text);
  assert.equal(result.text, "Quote for [[PERSON_1]], sent by [[NAME_1]]. Ask [[COMPANY_1]] and [[PERSON_2]].");
  // A registry name keeps its type; one-word findings are coded but not remembered.
  assert.deepEqual(result.remember, [{ value: "Noah Fischer", type: "PERSON" }]);
  assert.equal(await vault.codes.valueOf("NAME_1"), "Noah");
});

test("a person beats a name found by another model on the same words", async () => {
  const text = "Quote for Noah Fischer";
  const { protector } = setup([at(text, "Noah Fischer", "PERSON", 0.85), at(text, "Noah Fischer", "NAME", 0.99, SECOND)], {
    recognizers: { ...DECLARED, [SECOND]: ["NAME"] },
  });
  assert.equal((await protector.protect(text)).text, "Quote for [[PERSON_1]]");
});

test("one-word rules follow the configuration", async () => {
  const text = "Sent by Noah";
  const findings = [at(text, "Noah", "PERSON", 0.95)];
  const plain = await setup(findings, { config: { singleWordTypes: {}, rememberMinWords: 1 } }).protector.protect(text);
  assert.equal(plain.text, "Sent by [[PERSON_1]]");
  assert.deepEqual(plain.remember, [{ value: "Noah", type: "PERSON" }]);
});

test("a code needs all models that know the type to agree", async () => {
  const text = "Call Emma Clarke";
  const two = { ...DECLARED, [SECOND]: ["PERSON"] };
  const run = async (findings: Finding[], recognizers = two) => (await setup(findings, { recognizers }).protector.protect(text)).text;
  const first = at(text, "Emma Clarke", "PERSON", 0.95);
  assert.equal(await run([first, at(text, "Emma Clarke", "PERSON", 0.85, SECOND)]), "Call [[PERSON_1]]");
  assert.equal(await run([first, at(text, "Emma Clarke", "PERSON", 0.6, SECOND)]), "Call [PERSON]");
  // The second model knows the type and missed it: it disagrees.
  assert.equal(await run([first]), "Call [PERSON]");
  // A model that does not know the type has no say.
  assert.equal(await run([first], { ...DECLARED, [SECOND]: ["COMPANY"] }), "Call [[PERSON_1]]");
  // Found as a company by the second model: no agreement on the person.
  assert.equal(await run([first, at(text, "Emma Clarke", "COMPANY", 0.9, SECOND)], { ...DECLARED, [SECOND]: ["PERSON", "COMPANY"] }), "Call [PERSON]");
});

test("thresholds at the boundary: below cover stays in clear, code from 0.8", async () => {
  const text = "Call Emma Clarke";
  const run = async (score: number) => (await setup([at(text, "Emma Clarke", "PERSON", score)]).protector.protect(text)).text;
  assert.equal(await run(0.49), "Call Emma Clarke");
  assert.equal(await run(0.5), "Call [PERSON]");
  assert.equal(await run(0.79), "Call [PERSON]");
  assert.equal(await run(0.8), "Call [[PERSON_1]]");
});

test("a name that is also a place is protected as a name", async () => {
  const text = "Ask Jack London about it";
  const { protector } = setup([at(text, "Jack London", "PERSON", 0.85), at(text, "London", "LOCATION", 0.99)], {
    config: { types: { LOCATION: "keep" } },
  });
  assert.equal((await protector.protect(text)).text, "Ask [[PERSON_1]] about it");
});

test("places are labelled by default and left in clear with keep", async () => {
  const text = "Clients in Berlin";
  const findings = [at(text, "Berlin", "LOCATION", 0.99)];
  assert.equal((await setup(findings).protector.protect(text)).text, "Clients in [LOCATION]");
  const kept = await setup(findings, { config: { types: { LOCATION: "keep" } } }).protector.protect(text);
  assert.equal(kept.text, "Clients in Berlin");
  assert.deepEqual(kept.spans, []);
});

test("words of the allow list stay in clear, whoever found them", async () => {
  const text = "Harbor team moved to 42 Harbor Road";
  const { protector } = setup([at(text, "Harbor", "COMPANY", 0.9), at(text, "42 Harbor Road", "ADDRESS", 0.9)], {
    config: { allowList: ["harbor"] },
  });
  // The address is more than the allowed word: it is still covered.
  assert.equal((await protector.protect(text)).text, "Harbor team moved to [ADDRESS]");
});

test("the same name gets the same code in every text", async () => {
  const first = "Call Emma Clarke";
  const second = "EMMA CLARKE called back, then Emma Clarke again";
  const config = defineConfig();
  const vault = openVault({ path: ":memory:", key: randomBytes(32), config });
  const dictionary = buildDictionary([], config);
  const protect = (text: string, findings: Finding[]) =>
    createProtector({ config, dictionary, recognizer: fakeRecognizer(findings).recognizer, codes: vault.codes }).protect(text);
  assert.equal((await protect(first, [at(first, "Emma Clarke", "PERSON", 0.9)])).text, "Call [[PERSON_1]]");
  const again = await protect(second, [at(second, "EMMA CLARKE", "PERSON", 0.9), { ...at(second, "Emma Clarke", "PERSON", 0.9) }]);
  assert.equal(again.text, "[[PERSON_1]] called back, then [[PERSON_1]] again");
  assert.equal(again.remember.length, 1);
});

test("emoji before a name do not shift the replacement", async () => {
  const text = "👩‍💻 Call 😀 Emma Clarke";
  const { protector } = setup([at(text, "Emma Clarke", "PERSON", 0.9)]);
  assert.equal((await protector.protect(text)).text, "👩‍💻 Call 😀 [[PERSON_1]]");
});

test("the patterns mode reaches the recognizer and known names keep their codes", async () => {
  const text = "Ask Emma Clarke at emma@example.com";
  const { protector, modes } = setup([at(text, "emma@example.com", "EMAIL", 1, EMAIL)], {
    names: [{ value: "Emma Clarke", type: "PERSON" }],
    recognizers: { [EMAIL]: ["EMAIL"] },
  });
  const result = await protector.protect(text, { mode: "patterns" });
  assert.deepEqual(modes, ["patterns"]);
  assert.equal(result.text, "Ask [[PERSON_1]] at [EMAIL]");
  assert.deepEqual(result.remember, []);
});

test("if the recognizer fails, nothing is returned and no code is created", async () => {
  const config = defineConfig();
  const vault = openVault({ path: ":memory:", key: randomBytes(32), config });
  const recognizer: Recognizer = {
    analyze: async () => {
      throw new RecognizerError("unreachable", "Recognizer unreachable");
    },
    version: async () => "rec-v1",
  };
  const dictionary = buildDictionary([{ value: "Emma Clarke", type: "PERSON" }], config);
  const protector = createProtector({ config, dictionary, recognizer, codes: vault.codes });
  await assert.rejects(protector.protect("Call Emma Clarke"), RecognizerError);
  assert.equal(await vault.codes.valueOf("PERSON_1"), undefined);
});

test("a text without personal data comes back unchanged", async () => {
  const { protector } = setup([]);
  const result = await protector.protect("Order shipped on time.");
  assert.equal(result.text, "Order shipped on time.");
  assert.deepEqual(result.spans, []);
});

test("a company found inside an email does not turn the email into a code", async () => {
  const text = "Write to liam@bluefin.example today";
  const { protector, vault } = setup([at(text, "liam@bluefin.example", "EMAIL", 1, EMAIL), at(text, "bluefin", "COMPANY", 0.95)]);
  const result = await protector.protect(text);
  assert.equal(result.text, "Write to [EMAIL] today");
  assert.deepEqual(result.remember, []);
  assert.deepEqual(await vault.codes.list(), []);
});

test("a stretch joined from different types is labelled: no one found it as one value", async () => {
  const text = "Emma Clarke of Bluefin called";
  const { protector, vault } = setup(
    [at(text, "Emma Clarke", "PERSON", 0.97), at(text, "Clarke of Bluefin", "COMPANY", 0.6, SECOND)],
    { recognizers: { [MODEL]: ["PERSON"], [SECOND]: ["COMPANY"] } },
  );
  const result = await protector.protect(text);
  assert.equal(result.text, "[PERSON] called");
  assert.deepEqual(result.remember, []);
  assert.deepEqual(await vault.codes.list(), []);
});

test("a kept type around a name never leaves the name in clear", async () => {
  const text = "Meet in Emma Clarke Square";
  const { protector } = setup(
    [at(text, "Emma Clarke Square", "LOCATION", 0.9), at(text, "Emma Clarke", "PERSON", 0.95)],
    { config: { types: { LOCATION: "keep" } } },
  );
  assert.equal((await protector.protect(text)).text, "Meet in [PERSON]");
});

test("a rule that finds a value is certain: a second rule of the same type that missed it does not lower the agreement", async () => {
  const text = "Write to emma@example.com";
  const other = "recognizer:SecondEmailRecognizer";
  const recognizers = { [EMAIL]: ["EMAIL"], [other]: ["EMAIL"] };
  const findings = [at(text, "emma@example.com", "EMAIL", 1, EMAIL)];
  const config = { types: { EMAIL: "code" as const } };
  assert.equal((await setup(findings, { config, recognizers, rules: [EMAIL, other] }).protector.protect(text)).text, "Write to [[EMAIL_1]]");
  // Without the rules declared, every source estimates: the one that missed it brings the agreement to 0.
  assert.equal((await setup(findings, { config, recognizers }).protector.protect(text)).text, "Write to [EMAIL]");
});

test("a rule that finds a name codes it even when the model missed it", async () => {
  const text = "Ask Dr. Fischer";
  const titled = "recognizer:TitledNameRecognizer";
  const { protector } = setup([at(text, "Fischer", "PERSON", 0.9, titled)], {
    recognizers: { ...DECLARED, [titled]: ["PERSON"] }, rules: [titled], config: { singleWordTypes: {} },
  });
  assert.equal((await protector.protect(text)).text, "Ask Dr. [[PERSON_1]]");
});

test("models still need to agree when no rule found the value", async () => {
  const text = "Call Emma Clarke";
  const { protector } = setup([at(text, "Emma Clarke", "PERSON", 0.95)], {
    recognizers: { [MODEL]: ["PERSON"], [SECOND]: ["PERSON"], [EMAIL]: ["EMAIL"] }, rules: [EMAIL],
  });
  assert.equal((await protector.protect(text)).text, "Call [PERSON]");
});

test("a name inside an email does not split it: the type that covers it all wins", async () => {
  const text = "Write to giulia@bianchi-test.example";
  const findings = [at(text, "giulia@bianchi-test.example", "EMAIL", 1, EMAIL), at(text, "bianchi", "COMPANY", 1, "dictionary")];
  const { protector } = setup(findings, { config: { types: { EMAIL: "code" } }, rules: [EMAIL] });
  assert.equal((await protector.protect(text)).text, "Write to [[EMAIL_1]]");
});

test("each span tells where its value was in the original text", async () => {
  const text = "Call Emma Clarke, emma@example.com";
  const { protector } = setup([at(text, "Emma Clarke", "PERSON", 0.95), at(text, "emma@example.com", "EMAIL", 1, EMAIL)]);
  const result = await protector.protect(text);
  assert.deepEqual(result.spans.map((s) => [result.text.slice(s.start, s.end), text.slice(s.sourceStart, s.sourceEnd)]), [
    ["[[PERSON_1]]", "Emma Clarke"],
    ["[EMAIL]", "emma@example.com"],
  ]);
});

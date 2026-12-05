import { test } from "node:test";
import assert from "node:assert/strict";
import { defineConfig } from "../src/config.ts";
import { buildDictionary, fold, stripLegalForm } from "../src/dictionary.ts";
import type { KnownName } from "../src/types.ts";

const config = defineConfig();
const names: KnownName[] = [
  { value: "Emma Clarke", type: "PERSON" },
  { value: "Emma", type: "PERSON" },
  { value: "Liam", type: "PERSON" },
  { value: "Bluefin Logistics Ltd", type: "COMPANY" },
];

/** The matched pieces of text, to read the tests at a glance. */
const found = (text: string, list = names, cfg = config) =>
  buildDictionary(list, cfg).find(text).map((f) => text.slice(f.start, f.end));

test("finds known names with their type, source and full confidence", () => {
  const text = "Call with Emma Clarke of Bluefin Logistics Ltd. Call Liam back.";
  const findings = buildDictionary(names, config).find(text);
  assert.deepEqual(found(text), ["Emma Clarke", "Bluefin Logistics Ltd", "Liam"]);
  assert.deepEqual(findings[2], { start: 53, end: 57, type: "PERSON", score: 1, source: "dictionary", value: "Liam" });
});

test("a company is found without its legal form and keeps its full name as value", () => {
  const findings = buildDictionary(names, config).find("Order from Bluefin Logistics arrived");
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.value, "Bluefin Logistics Ltd");
});

test("legal forms are dropped only from companies", () => {
  const list: KnownName[] = [{ value: "Maria Sa", type: "PERSON" }];
  assert.deepEqual(found("Call Maria Sa or Maria", list), ["Maria Sa"]);
});

test("legal forms match with or without dots and in any case", () => {
  const forms = config.legalForms;
  assert.equal(stripLegalForm("Bluefin Logistics Ltd.", forms), "Bluefin Logistics");
  assert.equal(stripLegalForm("Nordwind GmbH", forms), "Nordwind");
  assert.equal(stripLegalForm("Lumen S.r.l.", forms), "Lumen");
  assert.equal(stripLegalForm("Lumen SRL", forms), "Lumen");
  assert.equal(stripLegalForm("Acme, Inc.", forms), "Acme");
  assert.equal(stripLegalForm("Ltd", forms), "Ltd");
  assert.equal(stripLegalForm("Bluefin Logistics", forms), "Bluefin Logistics");
});

test("the project can replace the legal forms", () => {
  const custom = defineConfig({ legalForms: ["KK"] });
  const list: KnownName[] = [{ value: "Sakura Trading KK", type: "COMPANY" }];
  assert.deepEqual(found("Invoice from Sakura Trading", list, custom), ["Sakura Trading"]);
  assert.deepEqual(found("Invoice from Sakura Trading", list, config), []);
});

test("case and accents do not hide a name", () => {
  const list: KnownName[] = [
    { value: "Zoë Müller", type: "PERSON" },
    { value: "Søren Ødegård", type: "PERSON" },
  ];
  assert.deepEqual(found("Met ZOE MULLER and soren odegard today", list), ["ZOE MULLER", "soren odegard"]);
  assert.deepEqual(found("Met Zoë Müller today", list), ["Zoë Müller"]);
  assert.equal(fold("Straße Ærø"), "strasse aero");
});

test("offsets point to the original text even when folding changes its length", () => {
  const text = "Café Straße: call Liam";
  assert.deepEqual(found(text), ["Liam"]);
});

test("a one-word name counts only when capitalized, accents included", () => {
  const list: KnownName[] = [
    { value: "Grace", type: "PERSON" },
    { value: "Zoë", type: "PERSON" },
  ];
  assert.deepEqual(found("Grace said thanks for your grace", list), ["Grace"]);
  assert.deepEqual(found("Zoe called, zoe again", list), ["Zoe"]);
  assert.deepEqual(found("Call emma clarke, not emma"), ["emma clarke"]);
});

test("only whole words match", () => {
  assert.deepEqual(found("William and Liam's sister"), ["Liam"]);
  assert.deepEqual(found("Bluefin Logisticsware"), []);
});

test("overlapping names keep the longest", () => {
  assert.deepEqual(found("Emma Clarke and Emma"), ["Emma Clarke", "Emma"]);
});

test("allow list words are never matched", () => {
  const cfg = defineConfig({ allowList: ["bluefin logistics"] });
  const list: KnownName[] = [{ value: "Bluefin Logistics", type: "COMPANY" }];
  assert.deepEqual(found("Bluefin Logistics newsletter", list, cfg), []);
});

test("empty input finds nothing", () => {
  assert.deepEqual(found(""), []);
  assert.deepEqual(found("Liam", [{ value: "  ", type: "PERSON" }]), []);
});

test("names added later are prepared like the first ones, and can be removed", () => {
  const dictionary = buildDictionary([], config);
  assert.equal(dictionary.size, 0);
  dictionary.add({ value: "Harbor Foods Inc.", type: "COMPANY" });
  dictionary.add({ value: "Noah Bennett", type: "PERSON" });
  dictionary.add({ value: "Noah Bennett", type: "PERSON" });
  assert.equal(dictionary.size, 2);
  const text = "Noah Bennett from Harbor Foods";
  assert.deepEqual(dictionary.find(text).map((f) => f.value), ["Noah Bennett", "Harbor Foods Inc."]);
  dictionary.remove({ value: "Noah Bennett", type: "PERSON" });
  assert.deepEqual(dictionary.find(text).map((f) => f.value), ["Harbor Foods Inc."]);
});

test("names in the allow list never enter the dictionary", () => {
  const dictionary = buildDictionary([{ value: "Bluefin Logistics", type: "COMPANY" }], defineConfig({ allowList: ["Bluefin Logistics"] }));
  assert.equal(dictionary.size, 0);
});

test("line breaks, double and non-breaking spaces do not hide a name", () => {
  for (const text of ["Emma  Clarke", "Emma\nClarke", "Emma\u00a0Clarke", "Emma \t\r\n Clarke"]) {
    assert.deepEqual(found(`Call ${text} now`), [text], JSON.stringify(text));
  }
  assert.deepEqual(found("Call Emma  Clarke", [{ value: "Emma   Clarke", type: "PERSON" }]), ["Emma  Clarke"]);
});

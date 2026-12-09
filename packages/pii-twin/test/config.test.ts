import { test } from "node:test";
import assert from "node:assert/strict";
import { configVersion, DEFAULT_CONFIG, defineConfig, releaseLine, treatmentOf } from "../src/config.ts";
import type { Finding } from "../src/types.ts";

const finding = (type: string, score: number): Finding => ({ start: 0, end: 4, type, score, source: "recognizer:test" });

test("defaults: cover 0.5, remember 0.8, people, names and companies coded", () => {
  const config = defineConfig();
  assert.deepEqual(config.thresholds, { cover: 0.5, remember: 0.8 });
  assert.deepEqual(config.types, { PERSON: "code", COMPANY: "code", NAME: "code" });
  assert.deepEqual(config.singleWordTypes, { PERSON: "NAME" });
  assert.equal(config.rememberMinWords, 2);
});

test("project options merge with the defaults", () => {
  const config = defineConfig({ thresholds: { cover: 0.6 }, types: { VAT_NUMBER: "code", PERSON: "label" } });
  assert.deepEqual(config.thresholds, { cover: 0.6, remember: 0.8 });
  assert.deepEqual(config.types, { PERSON: "label", COMPANY: "code", NAME: "code", VAT_NUMBER: "code" });
  assert.equal(DEFAULT_CONFIG.types["VAT_NUMBER"], undefined);
  assert.deepEqual(defineConfig({ legalForms: ["KK"] }).legalForms, ["KK"]);
});

test("invalid thresholds are rejected", () => {
  assert.throws(() => defineConfig({ thresholds: { cover: 0.9 } }), RangeError);
  assert.throws(() => defineConfig({ thresholds: { cover: -0.1 } }), RangeError);
  assert.throws(() => defineConfig({ thresholds: { remember: 1.2 } }), RangeError);
  assert.throws(() => defineConfig({ thresholds: { cover: Number.NaN } }), RangeError);
});

test("treatment follows thresholds and declared types", () => {
  const config = defineConfig();
  assert.equal(treatmentOf(finding("PERSON", 0.49), config), "ignore");
  assert.equal(treatmentOf(finding("PERSON", 0.5), config), "label");
  assert.equal(treatmentOf(finding("PERSON", 0.79), config), "label");
  assert.equal(treatmentOf(finding("PERSON", 0.8), config), "code");
  assert.equal(treatmentOf(finding("EMAIL", 1), config), "label");
});

test("undeclared types are labelled, never coded", () => {
  assert.equal(treatmentOf(finding("IBAN", 0.99), defineConfig()), "label");
});

test("the code needs agreement, while covering needs one confident finding", () => {
  const config = defineConfig();
  assert.equal(treatmentOf({ type: "PERSON", score: 0.95, agreement: 0.6 }, config), "label");
  assert.equal(treatmentOf({ type: "PERSON", score: 0.95, agreement: 0.8 }, config), "code");
  assert.equal(treatmentOf({ type: "PERSON", score: 0.4, agreement: 0.9 }, config), "ignore");
});

test("keep leaves a type in clear once it is found", () => {
  const config = defineConfig({ types: { LOCATION: "keep" } });
  assert.equal(treatmentOf(finding("LOCATION", 0.99), config), "keep");
  assert.equal(treatmentOf(finding("LOCATION", 0.3), config), "ignore");
  assert.equal(treatmentOf(finding("LOCATION", 0.99), defineConfig()), "label");
});

test("rememberMinWords is a whole number of at least 1", () => {
  assert.equal(defineConfig({ rememberMinWords: 1 }).rememberMinWords, 1);
  assert.throws(() => defineConfig({ rememberMinWords: 0 }), RangeError);
  assert.throws(() => defineConfig({ rememberMinWords: 1.5 }), RangeError);
});

test("config version changes with the one-word rules", () => {
  assert.notEqual(configVersion(defineConfig()), configVersion(defineConfig({ rememberMinWords: 3 })));
  assert.notEqual(configVersion(defineConfig()), configVersion(defineConfig({ singleWordTypes: {} })));
});

test("unknown treatments are refused", () => {
  assert.throws(() => defineConfig({ types: { LOCATION: "clear" as never } }), RangeError);
});

test("config version changes with the settings, not with their order", () => {
  const a = defineConfig({ types: { IBAN: "code" }, allowList: ["Acme", "Globex"] });
  const b = defineConfig({ types: { IBAN: "code" }, allowList: ["Globex", "Acme"] });
  assert.equal(configVersion(a), configVersion(b));
  assert.notEqual(configVersion(a), configVersion(defineConfig()));
  assert.notEqual(configVersion(defineConfig()), configVersion(defineConfig({ thresholds: { remember: 0.9 } })));
  assert.notEqual(configVersion(defineConfig()), configVersion(defineConfig({ legalForms: ["KK"] })));
  assert.match(configVersion(a), /^[0-9a-f]{12}$/);
});

test("a major or minor release changes the protection logic, a patch does not", () => {
  assert.equal(releaseLine("0.2.0"), "0.2");
  assert.equal(releaseLine("0.2.7"), "0.2");
  assert.equal(releaseLine("1.0.0-beta.1"), "1.0");
  assert.throws(() => releaseLine("next"), /Not a release version/);
});

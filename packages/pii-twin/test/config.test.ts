import { test } from "node:test";
import assert from "node:assert/strict";
import { configVersion, DEFAULT_CONFIG, defineConfig, treatmentOf } from "../src/config.ts";
import type { Finding } from "../src/types.ts";

const finding = (type: string, score: number): Finding => ({ start: 0, end: 4, type, score, source: "recognizer:test" });

test("defaults: cover 0.5, remember 0.8, people and companies coded", () => {
  const config = defineConfig();
  assert.deepEqual(config.thresholds, { cover: 0.5, remember: 0.8 });
  assert.deepEqual(config.types, { PERSON: "code", COMPANY: "code" });
});

test("project options merge with the defaults", () => {
  const config = defineConfig({ thresholds: { cover: 0.6 }, types: { VAT_NUMBER: "code", PERSON: "label" } });
  assert.deepEqual(config.thresholds, { cover: 0.6, remember: 0.8 });
  assert.deepEqual(config.types, { PERSON: "label", COMPANY: "code", VAT_NUMBER: "code" });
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

test("config version changes with the settings, not with their order", () => {
  const a = defineConfig({ types: { IBAN: "code" }, allowList: ["Acme", "Globex"] });
  const b = defineConfig({ types: { IBAN: "code" }, allowList: ["Globex", "Acme"] });
  assert.equal(configVersion(a), configVersion(b));
  assert.notEqual(configVersion(a), configVersion(defineConfig()));
  assert.notEqual(configVersion(defineConfig()), configVersion(defineConfig({ thresholds: { remember: 0.9 } })));
  assert.notEqual(configVersion(defineConfig()), configVersion(defineConfig({ legalForms: ["KK"] })));
  assert.match(configVersion(a), /^[0-9a-f]{12}$/);
});

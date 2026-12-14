import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalOf, configVersion, defineConfig, identityVersion } from "../src/config.ts";

const config = defineConfig();
const same = (type: string, ...values: string[]) => {
  const forms = new Set(values.map((value) => canonicalOf(config, type, value)));
  assert.equal(forms.size, 1, `${values.join(" | ")} → ${[...forms].join(" | ")}`);
};

test("names are one value whatever the case, accents, spaces, emoji or edge punctuation", () => {
  same("PERSON", "Zoë O’Brien", "ZOE O'BRIEN", "  zoe   o'brien ", "# Zoë O'Brien,", "Zoë O'Brien 🙂");
  same("CUSTOMER_CODE", "AB-12 ✓", "ab‐12");
});

test("emails, sites and codes drop what does not change them", () => {
  same("EMAIL", "Emma@Example.com", "mailto:emma@example.com", "emma@example.com.");
  same("URL", "https://www.bluefin.example/", "bluefin.example", "HTTP://bluefin.example");
  same("IBAN", "GB33 BUKB 2020 1555 5555 55", "gb33bukb20201555555555");
  same("COMPANY", "Bluefin Logistics Ltd.", "BLUEFIN LOGISTICS", "Bluefin Logistics, Ltd");
});

test("a phone number with + or 00 keeps its calling code; without, it takes phonePrefix", () => {
  same("PHONE", "+1 (555) 010-0123", "001 555 010 0123", "555-010-0123");
  const italian = defineConfig({ phonePrefix: "+39" });
  const forms = ["+39 347 123 4567", "0039 3471234567", "347 123 4567"].map((value) => canonicalOf(italian, "PHONE", value));
  assert.deepEqual(new Set(forms), new Set(["+393471234567"]));
  assert.notEqual(canonicalOf(config, "PHONE", "347 123 4567"), "+393471234567");
});

test("different values stay different", () => {
  assert.notEqual(canonicalOf(config, "PERSON", "Emma Clarke"), canonicalOf(config, "PERSON", "Emma Clark"));
  assert.notEqual(canonicalOf(config, "PHONE", "+44 20 7946 0958"), canonicalOf(config, "PHONE", "+1 20 7946 0958"));
});

test("the project can extend the standard form, and its version changes the identity", () => {
  const project = defineConfig({
    canonical: { version: "1", form: (type, value, standard) => (type === "TAX_ID" ? value.replace(/^IT/iu, "") : standard(type, value)) },
  });
  assert.equal(canonicalOf(project, "TAX_ID", "IT12345678901"), "12345678901");
  assert.equal(canonicalOf(project, "PERSON", "EMMA"), "emma");
  assert.notEqual(identityVersion(project), identityVersion(config));
  assert.notEqual(configVersion(project), configVersion(config));
  assert.notEqual(identityVersion(defineConfig({ phonePrefix: "+39" })), identityVersion(config));
});

test("a wrong phonePrefix or a project form without version is refused", () => {
  for (const phonePrefix of ["39", "+0", "+12345", "+1a"]) assert.throws(() => defineConfig({ phonePrefix }), /Invalid phonePrefix/);
  assert.throws(() => defineConfig({ canonical: { version: " ", form: (_t, v) => v } }), /needs a version/);
});

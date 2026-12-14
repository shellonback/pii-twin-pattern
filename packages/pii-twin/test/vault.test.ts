import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "../src/config.ts";
import { decrypt, deriveKeys, encrypt, VaultIntegrityError } from "../src/crypto.ts";
import { seal } from "../src/protected.ts";
import type { Pair } from "../src/types.ts";
import { openVault, rotateVaultKey } from "../src/vault.ts";
import { DatabaseSync } from "node:sqlite";

const config = defineConfig();
const key = randomBytes(32);
const memory = () => openVault({ path: ":memory:", key, config });

/** A vault file in a fresh temporary folder, removed after the test. */
function withFile(run: (path: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "pii-twin-"));
    try {
      await run(join(dir, "vault.sqlite"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test("the same value always gets the same code, and codes count per type", async () => {
  const { codes } = memory();
  assert.equal(await codes.codeFor("PERSON", "Emma Clarke"), "PERSON_1");
  assert.equal(await codes.codeFor("PERSON", "Liam"), "PERSON_2");
  assert.equal(await codes.codeFor("PERSON", "Emma Clarke"), "PERSON_1");
  assert.equal(await codes.codeFor("COMPANY", "Bluefin Logistics Ltd"), "COMPANY_1");
  assert.equal(await codes.valueOf("PERSON_2"), "Liam");
  assert.equal(await codes.valueOf("PERSON_99"), undefined);
});

test("case, accents, spaces and legal form do not create a new code", async () => {
  const { codes } = memory();
  const code = await codes.codeFor("PERSON", "Zoë Müller");
  assert.equal(await codes.codeFor("PERSON", "ZOE  MULLER "), code);
  const company = await codes.codeFor("COMPANY", "Bluefin Logistics Ltd");
  assert.equal(await codes.codeFor("COMPANY", "BLUEFIN LOGISTICS"), company);
  assert.equal(await codes.codeFor("COMPANY", "Bluefin Logistics Ltd."), company);
});

test("the legal form is dropped only from companies, and types never share a code", async () => {
  const { codes } = memory();
  assert.notEqual(await codes.codeFor("PERSON", "Maria Sa"), await codes.codeFor("PERSON", "Maria"));
  assert.notEqual(await codes.codeFor("PERSON", "Jordan"), await codes.codeFor("COMPANY", "Jordan"));
});

test("a registry value replaces the value shown, and the code stays the same", async () => {
  const { codes } = memory();
  const code = await codes.codeFor("COMPANY", "BLUEFIN LOGISTICS");
  assert.equal(await codes.codeFor("COMPANY", "Bluefin Logistics Ltd"), code);
  assert.equal(await codes.valueOf(code), "BLUEFIN LOGISTICS");
  assert.equal(await codes.codeFor("COMPANY", "Bluefin Logistics Ltd", { fromRegistry: true }), code);
  assert.equal(await codes.valueOf(code), "Bluefin Logistics Ltd");
});

test("a forgotten code is gone and its number is never given again", async () => {
  const { codes } = memory();
  await codes.codeFor("PERSON", "Monday");
  await codes.codeFor("PERSON", "Liam");
  assert.equal(await codes.forget("PERSON", "monday"), true);
  assert.equal(await codes.forget("PERSON", "Monday"), false);
  assert.equal(await codes.valueOf("PERSON_1"), undefined);
  assert.equal(await codes.codeFor("PERSON", "Monday"), "PERSON_3");
});

test("pairs are saved, replaced and found when their versions are old", async () => {
  const vault = memory();
  const pair = (id: string, config: string): Pair => ({
    id,
    sourceHash: vault.hashSource(`note ${id}`),
    text: seal("Call [[PERSON_1]] back"),
    spans: [{ start: 5, end: 16, type: "PERSON", replacement: "[[PERSON_1]]", score: 1 }],
    versions: { recognizer: "r1", config },
    createdAt: "2026-12-02T10:00:00.000Z",
  });
  await vault.pairs.save(pair("a", "c1"));
  await vault.pairs.save(pair("b", "c1"));
  await vault.pairs.save(pair("b", "c2"));
  assert.deepEqual(await vault.pairs.get("b"), pair("b", "c2"));
  assert.equal(await vault.pairs.get("missing"), undefined);
  assert.deepEqual(await vault.pairs.outdated({ recognizer: "r1", config: "c2" }, 10), ["a"]);
  assert.deepEqual(await vault.pairs.outdated({ recognizer: "r2", config: "c2" }, 1), ["a"]);
  assert.deepEqual(await vault.pairs.outdated({ recognizer: "r1", config: "c1" }, 10), ["b"]);
  assert.equal(await vault.pairs.delete("a"), true);
  assert.equal(await vault.pairs.delete("a"), false);
  assert.equal(await vault.pairs.get("a"), undefined);
});

test("the job cursor is kept across reopening and can be cleared", withFile(async (path) => {
  const first = openVault({ path, key, config });
  assert.equal(await first.cursor.get(), undefined);
  await first.cursor.set("42");
  await first.cursor.set("43");
  first.close();
  const second = openVault({ path, key, config });
  assert.equal(await second.cursor.get(), "43");
  await second.cursor.set(undefined);
  assert.equal(await second.cursor.get(), undefined);
  second.close();
}));

test("the source hash needs the key and changes with the text", () => {
  const a = memory();
  const b = openVault({ path: ":memory:", key: randomBytes(32), config });
  assert.equal(a.hashSource("Call Liam"), a.hashSource("Call Liam"));
  assert.notEqual(a.hashSource("Call Liam"), a.hashSource("Call Liam."));
  assert.notEqual(a.hashSource("Call Liam"), b.hashSource("Call Liam"));
});

test("remembered names are kept once, listed and removed", async () => {
  const { remembered } = memory();
  await remembered.add({ value: "Noah Bennett", type: "PERSON" });
  await remembered.add({ value: "NOAH BENNETT", type: "PERSON" });
  await remembered.add({ value: "Harbor Foods Inc.", type: "COMPANY" });
  assert.deepEqual(await remembered.list(), [
    { value: "Noah Bennett", type: "PERSON" },
    { value: "Harbor Foods Inc.", type: "COMPANY" },
  ]);
  assert.equal(await remembered.remove({ value: "noah bennett", type: "PERSON" }), true);
  assert.equal(await remembered.remove({ value: "Noah Bennett", type: "PERSON" }), false);
  assert.deepEqual(await remembered.list(), [{ value: "Harbor Foods Inc.", type: "COMPANY" }]);
});

test("data survives reopening, and values never appear in clear in the file", withFile(async (path) => {
  const first = openVault({ path, key, config });
  const code = await first.codes.codeFor("PERSON", "Emma Clarke");
  await first.remembered.add({ value: "Noah Bennett", type: "PERSON" });
  first.close();

  const second = openVault({ path, key, config });
  assert.equal(await second.codes.codeFor("PERSON", "Emma Clarke"), code);
  assert.equal(await second.codes.valueOf(code), "Emma Clarke");
  assert.equal(await second.codes.codeFor("PERSON", "Liam"), "PERSON_2");
  second.close();

  const raw = readFileSync(path).toString("latin1") + readFileSync(`${path}-wal`, { flag: "a+" }).toString("latin1");
  for (const name of ["Emma Clarke", "Noah Bennett", "Liam", "emma clarke"]) assert.equal(raw.includes(name), false, name);
}));

test("a different key cannot open the vault", withFile(async (path) => {
  openVault({ path, key, config }).close();
  assert.throws(() => openVault({ path, key: randomBytes(32), config }), /key does not match/);
  assert.throws(() => openVault({ path, key: randomBytes(16), config }), /32 bytes/);
}));

test("encrypted values fail with the wrong key, changed bytes or another row", () => {
  const keys = deriveKeys(key);
  const sealed = encrypt(keys.encrypt, "Emma Clarke", "PERSON_1");
  assert.equal(decrypt(keys.encrypt, sealed, "PERSON_1"), "Emma Clarke");
  assert.notDeepEqual(encrypt(keys.encrypt, "Emma Clarke", "PERSON_1"), sealed);
  assert.throws(() => decrypt(deriveKeys(randomBytes(32)).encrypt, sealed, "PERSON_1"));
  assert.throws(() => decrypt(keys.encrypt, sealed, "PERSON_2"));
  assert.throws(() => decrypt(keys.encrypt, sealed, "PERSON_2"), VaultIntegrityError);
  const changed = Buffer.from(sealed);
  changed[changed.length - 1] = (changed[changed.length - 1] ?? 0) ^ 1;
  assert.throws(() => decrypt(keys.encrypt, changed, "PERSON_1"));
});

test("the exit register keeps the prompt encrypted, newest first", withFile(async (path) => {
  const vault = openVault({ path, key, config });
  const first = await vault.exits.sent({
    prompt: "Call [[PERSON_1]]", counts: { PERSON: 1 }, labels: {}, codes: ["PERSON_1"], bareCodes: ["PERSON_1"], provider: "mock",
  });
  const second = await vault.exits.failed({ stage: "provider", reason: "Service unavailable" });
  const record = await vault.exits.get(first);
  assert.equal(record?.promptHash?.length, 64);
  assert.equal(record?.provider, "mock");
  assert.equal(await vault.exits.prompt(first), "Call [[PERSON_1]]");
  assert.equal(await vault.exits.prompt(second), undefined);
  assert.equal(await vault.exits.prompt("missing"), undefined);
  assert.deepEqual(record?.codes, ["PERSON_1"]);
  assert.deepEqual((await vault.exits.list()).map((r) => r.id), [second, first]);
  assert.deepEqual(await vault.exits.list({ limit: 1, offset: 1 }).then((r) => r.map((x) => x.id)), [first]);
  assert.equal(await vault.exits.get("missing"), undefined);
  vault.close();
  assert.equal(readFileSync(path).toString("latin1").includes("Call [[PERSON_1]]"), false);
}));

test("codes and pairs can be listed by the project's backend, newest first", async () => {
  const vault = memory();
  await vault.codes.codeFor("PERSON", "Emma Clarke");
  await vault.codes.codeFor("COMPANY", "Bluefin Logistics Ltd");
  await vault.remembered.add({ value: "Emma Clarke", type: "PERSON" });
  const listed = await vault.codes.list();
  assert.deepEqual(listed.map((c) => [c.code, c.type, c.value, c.remembered]), [
    ["COMPANY_1", "COMPANY", "Bluefin Logistics Ltd", false],
    ["PERSON_1", "PERSON", "Emma Clarke", true],
  ]);
  assert.deepEqual((await vault.codes.list({ limit: 1, offset: 1 })).map((c) => c.code), ["PERSON_1"]);
  const pair = (id: string): Pair => ({
    id, sourceHash: vault.hashSource(id), text: seal(`Note ${id}`), spans: [], versions: { recognizer: "r1", config: "c1" }, createdAt: "2026-12-04T10:00:00.000Z",
  });
  await vault.pairs.save(pair("a"));
  await vault.pairs.save(pair("b"));
  assert.deepEqual((await vault.pairs.list()).map((p) => p.id), ["b", "a"]);
});

test("notes the job could not protect are kept once, oldest first, and removed", async () => {
  const vault = memory();
  await vault.failed.add("n2", "too slow");
  await vault.failed.add("n1", "too long");
  await vault.failed.add("n2", "too slow again");
  assert.deepEqual(await vault.failed.list(), ["n2", "n1"]);
  assert.equal(await vault.failed.remove("n2"), true);
  assert.equal(await vault.failed.remove("n2"), false);
  assert.deepEqual(await vault.failed.list(), ["n1"]);
});

test("old records of the exit register can be deleted", async () => {
  const vault = memory();
  const old = await vault.exits.failed({ stage: "provider", reason: "down" });
  const limit = new Date(Date.now() + 1).toISOString();
  while (new Date().toISOString() <= limit) await new Promise((resolve) => setTimeout(resolve, 1));
  const recent = await vault.exits.sent({ prompt: "Hello", counts: {}, labels: {}, codes: [], bareCodes: [] });
  assert.equal(await vault.exits.prune(limit), 1);
  assert.equal(await vault.exits.get(old), undefined);
  assert.equal((await vault.exits.get(recent))?.status, "success");
});

test("a vault moves to a new key: codes and values stay, pairs are made again", withFile(async (path) => {
  const first = openVault({ path, key, config });
  const person = await first.codes.codeFor("PERSON", "Emma Clarke");
  const company = await first.codes.codeFor("COMPANY", "Bluefin Logistics Ltd");
  await first.remembered.add({ value: "Emma Clarke", type: "PERSON" });
  await first.cursor.set("42");
  await first.pairs.save({
    id: "n1", sourceHash: first.hashSource("Call Emma Clarke"), text: seal(`Call [[${person}]]`), spans: [],
    versions: { recognizer: "r1", config: "c1" }, createdAt: new Date().toISOString(),
  });
  first.close();

  const newKey = randomBytes(32);
  assert.throws(() => rotateVaultKey({ path, key: randomBytes(32), newKey, config }), /key does not match/);
  assert.equal(rotateVaultKey({ path, key, newKey, config }), 3);

  assert.throws(() => openVault({ path, key, config }), /key does not match/);
  const second = openVault({ path, key: newKey, config });
  assert.equal(await second.codes.valueOf(person), "Emma Clarke");
  assert.equal(await second.codes.codeFor("PERSON", "emma clarke"), person);
  assert.equal(await second.codes.codeFor("COMPANY", "Bluefin Logistics"), company);
  assert.equal(await second.codes.codeFor("PERSON", "Noah Fischer"), "PERSON_2");
  assert.deepEqual(await second.remembered.list(), [{ value: "Emma Clarke", type: "PERSON" }]);
  assert.equal((await second.codes.list()).find((entry) => entry.code === person)?.remembered, true);
  // The job starts from the first note again, and no saved hash matches its note.
  assert.equal(await second.cursor.get(), undefined);
  assert.notEqual((await second.pairs.get("n1"))?.sourceHash, second.hashSource("Call Emma Clarke"));
  second.close();
}));

test("the same value written two ways gets one code", async () => {
  const { codes } = openVault({ path: ":memory:", key, config: defineConfig({ phonePrefix: "+39" }) });
  const code = await codes.codeFor("PHONE", "+39 347 123 4567");
  assert.equal(await codes.codeFor("PHONE", "347 123 4567"), code);
  assert.equal(await codes.codeFor("URL", "https://www.bluefin.example/"), await codes.codeFor("URL", "bluefin.example"));
  assert.equal(await codes.codeFor("PERSON", " Emma Clarke"), await codes.codeFor("PERSON", "# Emma Clarke"));
});

test("when the form changes, the vault merges what became one value and keeps the oldest code", withFile(async (path) => {
  const before = openVault({ path, key, config });
  const first = await before.codes.codeFor("PHONE", "+39 347 123 4567");
  const second = await before.codes.codeFor("PHONE", "347 123 4567");
  assert.notEqual(first, second);
  await before.remembered.add({ type: "PHONE", value: "+39 347 123 4567" });
  await before.remembered.add({ type: "PHONE", value: "347 123 4567" });
  before.close();

  const after = openVault({ path, key, config: defineConfig({ phonePrefix: "+39" }) });
  assert.equal(await after.codes.codeFor("PHONE", "347 123 4567"), first);
  // The retired code still reveals texts made before, but is no longer listed.
  assert.equal(await after.codes.valueOf(second), "347 123 4567");
  assert.deepEqual((await after.codes.list()).map((c) => c.code), [first]);
  assert.equal((await after.remembered.list()).length, 1);
  after.close();
}));

test("a vault written with old fingerprints finds its codes again", withFile(async (path) => {
  const vault = openVault({ path, key, config });
  const code = await vault.codes.codeFor("PERSON", "Emma Clarke");
  vault.close();
  // A 0.1.0 vault: fingerprints of another form and no identity version.
  const db = new DatabaseSync(path);
  db.exec("UPDATE codes SET fingerprint = 'old-form'; DELETE FROM meta WHERE key = 'identity_version'");
  db.close();
  const reopened = openVault({ path, key, config });
  assert.equal(await reopened.codes.codeFor("PERSON", "emma clarke"), code);
  reopened.close();
}));

test("rotating the key keeps retired codes apart", withFile(async (path) => {
  const before = openVault({ path, key, config });
  await before.codes.codeFor("PHONE", "+39 347 123 4567");
  const second = await before.codes.codeFor("PHONE", "347 123 4567");
  before.close();
  const italian = defineConfig({ phonePrefix: "+39" });
  const newKey = randomBytes(32);
  rotateVaultKey({ path, key, newKey, config: italian });
  const after = openVault({ path, key: newKey, config: italian });
  assert.equal(await after.codes.valueOf(second), "347 123 4567");
  assert.equal((await after.codes.list()).length, 1);
  after.close();
}));

test("exit records older than the retention go by themselves", async () => {
  const vault = openVault({ path: ":memory:", key, config, exitRetention: 20 });
  const old = await vault.exits.failed({ stage: "provider", reason: "down", prompt: "Hello" });
  await new Promise((resolve) => setTimeout(resolve, 40));
  const recent = await vault.exits.failed({ stage: "provider", reason: "down" });
  assert.equal(await vault.exits.get(old), undefined);
  assert.equal(await vault.exits.prompt(old), undefined);
  assert.ok(await vault.exits.get(recent));
  assert.throws(() => openVault({ path: ":memory:", key, config, exitRetention: 0 }), /Invalid exitRetention/);
});

test("a 0.1.0 exit register gets the new columns and keeps its records", withFile(async (path) => {
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE exits (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, status TEXT NOT NULL, prompt_hash TEXT, counts TEXT,
    codes TEXT, bare_codes TEXT, stage TEXT, reason TEXT)`);
  db.prepare("INSERT INTO exits (id, created_at, status, counts, codes, bare_codes) VALUES ('old', ?, 'success', '{}', '[]', '[]')").run(new Date().toISOString());
  db.close();
  const vault = openVault({ path, key, config });
  assert.equal((await vault.exits.get("old"))?.status, "success");
  assert.equal(await vault.exits.prompt("old"), undefined);
  const id = await vault.exits.sent({ prompt: "Hi", counts: {}, labels: {}, codes: [], bareCodes: [] });
  assert.equal(await vault.exits.prompt(id), "Hi");
  vault.close();
}));

test("pairs are counted without reading them", async () => {
  const vault = memory();
  const pair = (id: string, config: string): Pair => ({
    id, sourceHash: "h", text: seal("Hi"), spans: [], versions: { recognizer: "r1", config }, createdAt: new Date().toISOString(),
  });
  await vault.pairs.save(pair("a", "c1"));
  await vault.pairs.save(pair("b", "c1"));
  await vault.pairs.save(pair("c", "c0"));
  assert.deepEqual(await vault.pairs.count({ recognizer: "r1", config: "c1" }), { total: 3, current: 2 });
  assert.deepEqual(await memory().pairs.count({ recognizer: "r1", config: "c1" }), { total: 0, current: 0 });
});

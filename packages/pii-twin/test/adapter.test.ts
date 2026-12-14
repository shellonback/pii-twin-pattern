import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { AdapterError, createSqlAdapter, type SqlQueries, type SqlRow } from "../src/adapter.ts";

const SQL: SqlQueries = {
  note: "SELECT id, body AS text, changed AS updated_at FROM crm_notes WHERE id = ?",
  firstChanged: "SELECT id, body AS text, changed AS updated_at FROM crm_notes ORDER BY changed, id LIMIT ?",
  changedAfter: "SELECT id, body AS text, changed AS updated_at FROM crm_notes WHERE (changed, id) > (?, ?) ORDER BY changed, id LIMIT ?",
  names: "SELECT name AS value, kind AS type FROM customers",
  allowList: "SELECT word FROM keep_words",
  existing: "SELECT id FROM crm_notes WHERE id IN (SELECT value FROM json_each(?))",
};

/** A project database with its own table and column names. */
function project(idType = "TEXT", sql: SqlQueries = SQL) {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE crm_notes (id ${idType} PRIMARY KEY, body TEXT, changed TEXT);
    CREATE TABLE customers (name TEXT, kind TEXT);
    CREATE TABLE keep_words (word TEXT);`);
  const query = (sql: string, params: readonly unknown[]) => db.prepare(sql).all(...(params as never[])) as SqlRow[];
  return { db, adapter: createSqlAdapter({ query, sql }) };
}

test("reads a note with the standard fields", async () => {
  const { db, adapter } = project();
  db.prepare("INSERT INTO crm_notes VALUES (?, ?, ?)").run("a", "Call Liam Carter", "2026-01-01T10:00:00Z");
  assert.deepEqual(await adapter.notes.get("a"), { id: "a", text: "Call Liam Carter", updatedAt: "2026-01-01T10:00:00Z" });
  assert.equal(await adapter.notes.get("missing"), undefined);
});

test("pages through changed notes without skipping those changed in the same second", async () => {
  const { db, adapter } = project();
  const insert = db.prepare("INSERT INTO crm_notes VALUES (?, ?, ?)");
  for (const id of ["c", "a", "b"]) insert.run(id, `note ${id}`, "2026-01-01T10:00:00Z");
  insert.run("d", "note d", "2026-01-02T10:00:00Z");

  const first = await adapter.notes.changedSince(undefined, 2);
  assert.deepEqual(first.notes.map((note) => note.id), ["a", "b"]);
  const second = await adapter.notes.changedSince(first.cursor, 2);
  assert.deepEqual(second.notes.map((note) => note.id), ["c", "d"]);
  const empty = await adapter.notes.changedSince(second.cursor, 2);
  assert.deepEqual(empty, { notes: [], cursor: second.cursor });

  // A note edited later comes back once.
  db.prepare("UPDATE crm_notes SET changed = ? WHERE id = ?").run("2026-01-03T10:00:00Z", "a");
  const edited = await adapter.notes.changedSince(second.cursor, 2);
  assert.deepEqual(edited.notes.map((note) => note.id), ["a"]);
});

test("keeps integer ids as integers in the cursor and as strings in notes", async () => {
  const { db, adapter } = project("INTEGER");
  const insert = db.prepare("INSERT INTO crm_notes VALUES (?, ?, ?)");
  for (const id of [2, 10, 1]) insert.run(id, `note ${id}`, "2026-01-01T10:00:00Z");
  const first = await adapter.notes.changedSince(undefined, 2);
  assert.deepEqual(first.notes.map((note) => note.id), ["1", "2"]);
  const second = await adapter.notes.changedSince(first.cursor, 2);
  assert.deepEqual(second.notes.map((note) => note.id), ["10"]);
  assert.equal((await adapter.notes.get("10"))?.text, "note 10");
});

test("turns dates from the driver into ISO strings", async () => {
  const when = new Date("2026-02-03T04:05:06Z");
  const adapter = createSqlAdapter({ query: () => [{ id: "a", text: "x", updated_at: when }], sql: SQL });
  const { notes, cursor } = await adapter.notes.changedSince(undefined, 5);
  assert.equal(notes[0]?.updatedAt, "2026-02-03T04:05:06.000Z");
  assert.deepEqual(JSON.parse(cursor!), ["2026-02-03T04:05:06.000Z", "a"]);
});

test("reads names and the allow list", async () => {
  const { db, adapter } = project();
  db.prepare("INSERT INTO customers VALUES (?, ?)").run("Bluefin Logistics Ltd", "COMPANY");
  db.prepare("INSERT INTO keep_words VALUES (?)").run("ISO");
  assert.deepEqual(await adapter.names.names(), [{ value: "Bluefin Logistics Ltd", type: "COMPANY" }]);
  assert.deepEqual(await adapter.names.allowList(), ["ISO"]);
});

test("refuses rows with a wrong shape, without the value in the message", async () => {
  const cases: [string, SqlRow][] = [
    ["text must be a string", { id: "a", text: null, updated_at: "2026-01-01" }],
    ["id must be a string or an integer", { id: 1.5, text: "x", updated_at: "2026-01-01" }],
    ["updated_at must be a date or a string", { id: "a", text: "x", updated_at: null }],
  ];
  for (const [message, row] of cases) {
    const adapter = createSqlAdapter({ query: () => [row], sql: SQL });
    await assert.rejects(adapter.notes.get("a"), (error: Error) => error instanceof AdapterError && error.message.includes(message));
  }
  const names = createSqlAdapter({ query: () => [{ value: "Emma Clarke", type: "" }], sql: SQL });
  await assert.rejects(names.names.names(), (error: Error) => error instanceof AdapterError && !error.message.includes("Emma"));
  const words = createSqlAdapter({ query: () => [{ word: 42 }], sql: SQL });
  await assert.rejects(words.names.allowList(), AdapterError);
});

test("refuses a query that ignores the cursor or the limit", async () => {
  const row = { id: "a", text: "x", updated_at: "2026-01-01" };
  const stuck = createSqlAdapter({ query: () => [row], sql: SQL });
  const { cursor } = await stuck.notes.changedSince(undefined, 5);
  await assert.rejects(stuck.notes.changedSince(cursor, 5), /already read/);
  const greedy = createSqlAdapter({ query: () => [row, { ...row, id: "b" }], sql: SQL });
  await assert.rejects(greedy.notes.changedSince(undefined, 1), /more rows than the limit/);
});

test("refuses a cursor it did not write and missing queries", async () => {
  const { adapter } = project();
  await assert.rejects(adapter.notes.changedSince("42", 5), /not written by this adapter/);
  assert.throws(() => createSqlAdapter({ query: () => [], sql: { ...SQL, names: " " } }), /Missing SQL query: names/);
});

test("tells which notes still exist in one query, with text and integer ids", async () => {
  for (const idType of ["TEXT", "INTEGER"]) {
    const { db, adapter } = project(idType);
    const insert = db.prepare("INSERT INTO crm_notes VALUES (?, ?, ?)");
    insert.run(idType === "TEXT" ? "1" : 1, "note", "2026-01-01T10:00:00Z");
    insert.run(idType === "TEXT" ? "10" : 10, "note", "2026-01-01T10:00:00Z");
    assert.deepEqual((await adapter.notes.existing!(["1", "2", "10"])).sort(), ["1", "10"]);
  }
});

test("without the existing query the note source has no existing", () => {
  const { existing: _, ...rest } = SQL;
  assert.equal(project("TEXT", rest).adapter.notes.existing, undefined);
  assert.throws(() => createSqlAdapter({ query: () => [], sql: { ...SQL, existing: " " } }), TypeError);
});

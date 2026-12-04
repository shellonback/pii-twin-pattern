import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** The demo's stand-in for the database of an adopting project. */
export const PROJECT_DB = join(import.meta.dirname, "project.sqlite");

interface DemoData {
  registry: { value: string; type: string }[];
  allowList: string[];
  notes: { id: string; text: string }[];
}

/** Creates the project database from data.json, unless it exists already. */
export function seed(path = PROJECT_DB, reset = false): void {
  if (reset) for (const file of [path, `${path}-wal`, `${path}-shm`]) rmSync(file, { force: true });
  if (existsSync(path)) return;
  const data = JSON.parse(readFileSync(join(import.meta.dirname, "data.json"), "utf8")) as DemoData;
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE notes (id TEXT PRIMARY KEY, text TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE registry (value TEXT NOT NULL, type TEXT NOT NULL);
    CREATE TABLE allow_words (word TEXT NOT NULL);
  `);
  const start = Date.parse("2026-12-01T09:00:00.000Z");
  data.notes.forEach((note, i) => {
    db.prepare("INSERT INTO notes (id, text, updated_at) VALUES (?, ?, ?)").run(note.id, note.text, new Date(start + i * 60_000).toISOString());
  });
  for (const name of data.registry) db.prepare("INSERT INTO registry (value, type) VALUES (?, ?)").run(name.value, name.type);
  for (const word of data.allowList) db.prepare("INSERT INTO allow_words (word) VALUES (?)").run(word);
  db.close();
}

if (import.meta.main) {
  seed(PROJECT_DB, process.argv.includes("--reset"));
  console.log("Project database ready");
}

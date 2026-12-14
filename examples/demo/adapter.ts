import { DatabaseSync } from "node:sqlite";
import { createSqlAdapter, fold, type NameSource, type NoteSource, type SqlRow } from "@shellonback/pii-twin";

/** What the demo project gives PII Twin: its notes and names, read only, plus its own search. */
export interface ProjectAdapter {
  notes: NoteSource;
  names: NameSource;
  /** The project's own search on the original notes: ids of the notes that fit the question. */
  search(question: string, limit?: number): string[];
  /** The original notes, for the demo page. */
  all(): { id: string; text: string; updatedAt: string }[];
  close(): void;
}

// Words too common to choose notes by.
const STOP_WORDS = new Set(["the", "and", "did", "does", "how", "many", "what", "who", "when", "with", "from", "have", "has", "about", "for"]);

export function openProjectAdapter(path: string): ProjectAdapter {
  // Read-only connection: the library can never write to the project's data.
  const db = new DatabaseSync(path, { readOnly: true });
  const { notes, names } = createSqlAdapter({
    query: (sql, params) => db.prepare(sql).all(...(params as never[])) as SqlRow[],
    sql: {
      note: "SELECT id, text, updated_at FROM notes WHERE id = ?",
      firstChanged: "SELECT id, text, updated_at FROM notes ORDER BY updated_at, id LIMIT ?",
      changedAfter: "SELECT id, text, updated_at FROM notes WHERE (updated_at, id) > (?, ?) ORDER BY updated_at, id LIMIT ?",
      names: "SELECT value, type FROM registry",
      allowList: "SELECT word FROM allow_words",
      existing: "SELECT id FROM notes WHERE id IN (SELECT value FROM json_each(?))",
    },
  });

  return {
    notes,
    names,
    search(question, limit = 10) {
      const words = fold(question).split(/[^\p{L}\p{N}]+/u).filter((word) => word.length >= 3 && !STOP_WORDS.has(word));
      if (words.length === 0) return [];
      const rows = db.prepare("SELECT id, text FROM notes ORDER BY updated_at").all() as { id: string; text: string }[];
      return rows.filter((row) => words.some((word) => fold(row.text).includes(word))).slice(0, limit).map((row) => row.id);
    },
    all: () => db.prepare("SELECT id, text, updated_at AS updatedAt FROM notes ORDER BY id").all() as { id: string; text: string; updatedAt: string }[],
    close: () => db.close(),
  };
}

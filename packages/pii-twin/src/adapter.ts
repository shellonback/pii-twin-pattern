import type { NameSource, NoteSource } from "./contracts.ts";
import type { KnownName, Note } from "./types.ts";

/** A row as the project's driver returns it. */
export type SqlRow = Readonly<Record<string, unknown>>;

/** Runs one read query with positional parameters, through the project's own driver. */
export type SqlQuery = (sql: string, params: readonly unknown[]) => Promise<readonly SqlRow[]> | readonly SqlRow[];

/**
 * The project's queries, in its own SQL dialect.
 * Notes give the columns id, text, updated_at; names give value, type; the allow list gives word.
 */
export interface SqlQueries {
  /** One note. Parameters: id. */
  note: string;
  /** The first notes, by updated_at then id. Parameters: limit. */
  firstChanged: string;
  /** Notes after the last one read, by updated_at then id. Parameters: updated_at, id, limit. */
  changedAfter: string;
  /** Names to find. No parameters. */
  names: string;
  /** Words never masked. No parameters. */
  allowList: string;
  /** Optional: which of the given notes still exist, giving the column id. Parameters: the ids as one JSON array text. */
  existing?: string;
}

export interface SqlAdapterOptions {
  /** Should run on a read-only connection: the library never writes to the project's data. */
  query: SqlQuery;
  sql: SqlQueries;
}

/** The project's database seen by the library. */
export interface SqlAdapter {
  notes: NoteSource;
  names: NameSource;
}

/** The project's data has an unexpected shape: the twin stops and nothing is sent. */
export class AdapterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdapterError";
  }
}

type Key = string | number;

/** Adapter between a SQL database and the library, for any driver. */
export function createSqlAdapter(options: SqlAdapterOptions): SqlAdapter {
  const { query, sql } = options;
  for (const name of ["note", "firstChanged", "changedAfter", "names", "allowList"] as const) {
    if (typeof sql?.[name] !== "string" || sql[name].trim() === "") throw new TypeError(`Missing SQL query: ${name}`);
  }
  if (sql.existing !== undefined && (typeof sql.existing !== "string" || sql.existing.trim() === "")) throw new TypeError("Empty SQL query: existing");

  async function rows(name: keyof SqlQueries, params: readonly unknown[]): Promise<readonly SqlRow[]> {
    const result = await query(sql[name] as string, params);
    if (!Array.isArray(result)) throw new AdapterError(`Query ${name} did not return rows`);
    return result;
  }

  const notes: NoteSource = {
    async get(id) {
      const [row] = await rows("note", [id]);
      return row && readNote(row, "note", 0).note;
    },
    async changedSince(cursor, limit) {
      const name = cursor === undefined ? "firstChanged" : "changedAfter";
      const read = await rows(name, cursor === undefined ? [limit] : [...readCursor(cursor), limit]);
      if (read.length > limit) throw new AdapterError(`Query ${name} returned more rows than the limit`);
      const parsed = read.map((row, index) => readNote(row, name, index));
      const last = parsed.at(-1);
      if (!last) return { notes: [], cursor };
      const next = JSON.stringify(last.key);
      // A cursor that does not move would read the same notes forever.
      if (next === cursor) throw new AdapterError(`Query ${name} returned notes that were already read`);
      return { notes: parsed.map((item) => item.note), cursor: next };
    },
  };
  if (sql.existing) {
    notes.existing = async (ids) => (await rows("existing", [JSON.stringify(ids)])).map((row, index) => readId(row, `Query existing, row ${index}`));
  }

  const names: NameSource = {
    async names() {
      return (await rows("names", [])).map((row, index): KnownName => ({
        value: text(row, "value", "names", index),
        type: text(row, "type", "names", index),
      }));
    },
    async allowList() {
      return (await rows("allowList", [])).map((row, index) => text(row, "word", "allowList", index));
    },
  };

  return { notes, names };
}

// Errors name the query, the row and the column, never the value: it may be personal data.
function text(row: SqlRow, column: string, name: string, index: number): string {
  const value = row[column];
  if (typeof value !== "string" || value.trim() === "") throw new AdapterError(`Query ${name}, row ${index}: ${column} must be a non-empty string`);
  return value;
}

function readNote(row: SqlRow, name: string, index: number): { note: Note; key: [Key, Key] } {
  const where = `Query ${name}, row ${index}`;
  const id = row.id;
  readId(row, where);
  if (typeof row.text !== "string") throw new AdapterError(`${where}: text must be a string`);
  const updated = row.updated_at;
  let updatedAt: string;
  if (updated instanceof Date && !Number.isNaN(updated.getTime())) updatedAt = updated.toISOString();
  else if (typeof updated === "string" && updated !== "") updatedAt = updated;
  else throw new AdapterError(`${where}: updated_at must be a date or a string`);
  // The cursor keeps id and updated_at as the database gave them, so the next query compares like with like.
  const key: [Key, Key] = [typeof updated === "string" ? updated : updatedAt, id as Key];
  return { note: { id: String(id), text: row.text, updatedAt }, key };
}

function readId(row: SqlRow, where: string): string {
  const id = row.id;
  if (!(typeof id === "string" && id !== "") && !Number.isSafeInteger(id)) throw new AdapterError(`${where}: id must be a string or an integer`);
  return String(id);
}

function readCursor(cursor: string): [Key, Key] {
  let value: unknown;
  try {
    value = JSON.parse(cursor);
  } catch {
    value = undefined;
  }
  const valid = Array.isArray(value) && value.length === 2 && value.every((item) => typeof item === "string" || Number.isSafeInteger(item));
  if (!valid) throw new AdapterError("The stored cursor was not written by this adapter");
  return value as [Key, Key];
}

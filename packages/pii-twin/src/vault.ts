import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { canonicalOf, identityVersion, type PiiTwinConfig } from "./config.ts";
import type { CodeStore, CursorStore, ExitLog, ExitRecord, ExitStage, FailedNotes, PairStore, RememberedNames } from "./contracts.ts";
import { decrypt, deriveKeys, encrypt, fingerprint, type VaultKeys } from "./crypto.ts";
import { seal } from "./protected.ts";
import { type EntityType, type KnownName, type MaskedSpan, type Pair, type PairVersions } from "./types.ts";

export interface VaultOptions {
  /** SQLite file, outside the repo; ":memory:" for tests. */
  path: string;
  /** 32 bytes from a server environment variable, never stored in the vault. */
  key: Uint8Array;
  config: PiiTwinConfig;
  /** Milliseconds an exit record is kept, then deleted with its prompt; Infinity keeps them. 24 hours if left out. */
  exitRetention?: number;
}

export const DEFAULT_EXIT_RETENTION = 24 * 60 * 60 * 1000;

/** Codes, pairs and remembered names of the library, encrypted where they hold values. */
export interface Vault {
  codes: CodeStore;
  pairs: PairStore;
  remembered: RememberedNames;
  cursor: CursorStore;
  failed: FailedNotes;
  exits: ExitLog;
  /** Keyed hash of a source text, to notice when the note changes. */
  hashSource(text: string): string;
  close(): void;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS counters (type TEXT PRIMARY KEY, last INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS codes (
    code TEXT PRIMARY KEY, type TEXT NOT NULL, fingerprint TEXT NOT NULL UNIQUE,
    value BLOB NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS remembered (
    fingerprint TEXT PRIMARY KEY, type TEXT NOT NULL, value BLOB NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS pairs (
    id TEXT PRIMARY KEY, source_hash TEXT NOT NULL, text TEXT NOT NULL, spans TEXT NOT NULL,
    recognizer_version TEXT NOT NULL, config_version TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS pairs_versions ON pairs (recognizer_version, config_version);
  CREATE TABLE IF NOT EXISTS exits (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, status TEXT NOT NULL, prompt_hash TEXT, counts TEXT,
    codes TEXT, bare_codes TEXT, stage TEXT, reason TEXT);
  CREATE INDEX IF NOT EXISTS exits_created ON exits (created_at);
  CREATE TABLE IF NOT EXISTS failed_notes (id TEXT PRIMARY KEY, reason TEXT NOT NULL, failed_at TEXT NOT NULL);
`;

// "BLUEFIN LOGISTICS" and "Bluefin Logistics Ltd", or "+1 555 0100" and "555-0100", are one value.
function identityOf(keys: VaultKeys, config: PiiTwinConfig, type: EntityType, value: string): string {
  return fingerprint(keys.fingerprint, type, canonicalOf(config, type, value));
}

// A code merged into an older one: no fingerprint matches it, but its value still reveals old texts.
const RETIRED = "retired:";

/** Opens the vault, creating its tables the first time. */
export function openVault({ path, key, config, exitRetention = DEFAULT_EXIT_RETENTION }: VaultOptions): Vault {
  if (!(exitRetention > 0)) throw new RangeError(`Invalid exitRetention: need milliseconds above 0, got ${exitRetention}`);
  const keys = deriveKeys(key);
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA);
  addColumns(db, "exits", { prompt: "BLOB", labels: "TEXT", provider: "TEXT", checked: "TEXT" });
  checkKey(db, keys);
  refreshIdentities(db, keys, config);

  const identity = (type: EntityType, value: string): string => identityOf(keys, config, type, value);
  const now = () => new Date().toISOString();
  // Old records go at every new one, so the register never grows past its retention.
  const expire = () => {
    if (exitRetention !== Infinity) db.prepare("DELETE FROM exits WHERE created_at < ?").run(new Date(Date.now() - exitRetention).toISOString());
  };
  expire();

  const codes: CodeStore = {
    async codeFor(type, value, options = {}) {
      const id = identity(type, value);
      return transaction(db, () => {
        const row = db.prepare("SELECT code FROM codes WHERE fingerprint = ?").get(id) as { code: string } | undefined;
        if (row) {
          if (options.fromRegistry) {
            db.prepare("UPDATE codes SET value = ? WHERE code = ?").run(encrypt(keys.encrypt, value, row.code), row.code);
          }
          return row.code;
        }
        // The counter lives apart from the codes, so a deleted number is never given again.
        const { last } = db
          .prepare("INSERT INTO counters (type, last) VALUES (?, 1) ON CONFLICT (type) DO UPDATE SET last = last + 1 RETURNING last")
          .get(type) as { last: number };
        const code = `${type}_${last}`;
        db.prepare("INSERT INTO codes (code, type, fingerprint, value, created_at) VALUES (?, ?, ?, ?, ?)").run(
          code, type, id, encrypt(keys.encrypt, value, code), now());
        return code;
      });
    },
    async valueOf(code) {
      const row = db.prepare("SELECT value FROM codes WHERE code = ?").get(code) as { value: Uint8Array } | undefined;
      return row ? decrypt(keys.encrypt, row.value, code) : undefined;
    },
    async forget(type, value) {
      return db.prepare("DELETE FROM codes WHERE fingerprint = ?").run(identity(type, value)).changes > 0;
    },
    async list({ limit = 50, offset = 0 } = {}) {
      const rows = db
        .prepare(
          `SELECT c.code, c.type, c.value, c.created_at, r.fingerprint IS NOT NULL AS remembered
           FROM codes c LEFT JOIN remembered r ON r.fingerprint = c.fingerprint
           WHERE c.fingerprint NOT LIKE '${RETIRED}%'
           ORDER BY c.created_at DESC, c.rowid DESC LIMIT ? OFFSET ?`,
        )
        .all(limit, offset) as { code: string; type: string; value: Uint8Array; created_at: string; remembered: number }[];
      return rows.map((row) => ({
        code: row.code,
        type: row.type,
        value: decrypt(keys.encrypt, row.value, row.code),
        remembered: row.remembered === 1,
        createdAt: row.created_at,
      }));
    },
  };

  const pairs: PairStore = {
    async get(id) {
      const row = db.prepare("SELECT * FROM pairs WHERE id = ?").get(id) as PairRow | undefined;
      return row ? toPair(row) : undefined;
    },
    async save(pair) {
      db.prepare(
        `INSERT INTO pairs (id, source_hash, text, spans, recognizer_version, config_version, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET source_hash = excluded.source_hash, text = excluded.text, spans = excluded.spans,
           recognizer_version = excluded.recognizer_version, config_version = excluded.config_version, created_at = excluded.created_at`,
      ).run(pair.id, pair.sourceHash, pair.text, JSON.stringify(pair.spans), pair.versions.recognizer, pair.versions.config, pair.createdAt);
    },
    async outdated(current: PairVersions, limit) {
      const rows = db
        .prepare("SELECT id FROM pairs WHERE recognizer_version != ? OR config_version != ? ORDER BY id LIMIT ?")
        .all(current.recognizer, current.config, limit) as { id: string }[];
      return rows.map((row) => row.id);
    },
    async delete(id) {
      return db.prepare("DELETE FROM pairs WHERE id = ?").run(id).changes > 0;
    },
    async list({ limit = 50, offset = 0 } = {}) {
      const rows = db.prepare("SELECT * FROM pairs ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?").all(limit, offset) as PairRow[];
      return rows.map(toPair);
    },
    async ids({ after, limit }) {
      const rows = (after === undefined
        ? db.prepare("SELECT id FROM pairs ORDER BY id LIMIT ?").all(limit)
        : db.prepare("SELECT id FROM pairs WHERE id > ? ORDER BY id LIMIT ?").all(after, limit)) as { id: string }[];
      return rows.map((row) => row.id);
    },
    async count(current) {
      const row = db
        .prepare("SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE recognizer_version = ? AND config_version = ?) AS current FROM pairs")
        .get(current.recognizer, current.config) as { total: number; current: number };
      return { total: Number(row.total), current: Number(row.current) };
    },
  };

  const cursor: CursorStore = {
    async get() {
      const row = db.prepare("SELECT value FROM meta WHERE key = 'job_cursor'").get() as { value: string } | undefined;
      return row?.value;
    },
    async set(value) {
      if (value === undefined) db.prepare("DELETE FROM meta WHERE key = 'job_cursor'").run();
      else db.prepare("INSERT INTO meta (key, value) VALUES ('job_cursor', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(value);
    },
  };

  const remembered: RememberedNames = {
    async list() {
      const rows = db.prepare("SELECT fingerprint, type, value FROM remembered ORDER BY rowid").all() as RememberedRow[];
      return rows.map((row) => ({ type: row.type, value: decrypt(keys.encrypt, row.value, row.fingerprint) }));
    },
    async add(name: KnownName) {
      const id = identity(name.type, name.value);
      db.prepare("INSERT OR IGNORE INTO remembered (fingerprint, type, value, created_at) VALUES (?, ?, ?, ?)").run(
        id, name.type, encrypt(keys.encrypt, name.value, id), now());
    },
    async remove(name: KnownName) {
      return db.prepare("DELETE FROM remembered WHERE fingerprint = ?").run(identity(name.type, name.value)).changes > 0;
    },
  };

  const failed: FailedNotes = {
    async list() {
      return (db.prepare("SELECT id FROM failed_notes ORDER BY failed_at, rowid").all() as { id: string }[]).map((row) => row.id);
    },
    async add(id, reason) {
      db.prepare("INSERT INTO failed_notes (id, reason, failed_at) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET reason = excluded.reason").run(
        id, reason, now());
    },
    async remove(id) {
      return db.prepare("DELETE FROM failed_notes WHERE id = ?").run(id).changes > 0;
    },
  };

  const exits: ExitLog = {
    async sent({ prompt, counts, labels, codes: sentCodes, bareCodes, provider, checked }) {
      const id = randomUUID();
      db.prepare(
        `INSERT INTO exits (id, created_at, status, prompt_hash, prompt, counts, labels, codes, bare_codes, provider, checked)
         VALUES (?, ?, 'success', ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id, now(), fingerprint(keys.fingerprint, "prompt", prompt), encrypt(keys.encrypt, prompt, `exit:${id}`), JSON.stringify(counts),
        JSON.stringify(labels), JSON.stringify(sentCodes), JSON.stringify(bareCodes), provider ?? null, checked ? JSON.stringify(checked) : null);
      expire();
      return id;
    },
    async failed({ stage, reason, prompt, provider, checked }) {
      const id = randomUUID();
      db.prepare("INSERT INTO exits (id, created_at, status, stage, reason, prompt, provider, checked) VALUES (?, ?, 'error', ?, ?, ?, ?, ?)").run(
        id, now(), stage, reason, prompt === undefined ? null : encrypt(keys.encrypt, prompt, `exit:${id}`), provider ?? null,
        checked ? JSON.stringify(checked) : null);
      expire();
      return id;
    },
    async prompt(id) {
      const row = db.prepare("SELECT prompt FROM exits WHERE id = ?").get(id) as { prompt: Uint8Array | null } | undefined;
      return row?.prompt ? seal(decrypt(keys.encrypt, row.prompt, `exit:${id}`)) : undefined;
    },
    async get(id) {
      const row = db.prepare(`SELECT ${EXIT_COLUMNS} FROM exits WHERE id = ?`).get(id) as ExitRow | undefined;
      return row ? toExit(row) : undefined;
    },
    async list({ limit = 50, offset = 0 } = {}) {
      const rows = db
        .prepare(`SELECT ${EXIT_COLUMNS} FROM exits ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`)
        .all(limit, offset) as ExitRow[];
      return rows.map(toExit);
    },
    async prune(before) {
      return Number(db.prepare("DELETE FROM exits WHERE created_at < ?").run(before).changes);
    },
  };

  return {
    codes,
    pairs,
    remembered,
    cursor,
    failed,
    exits,
    hashSource: (text) => fingerprint(keys.fingerprint, "source", text),
    close: () => db.close(),
  };
}

export interface RotateKeyOptions {
  path: string;
  /** The key the vault was written with. */
  key: Uint8Array;
  /** The key it will need from now on: 32 bytes. */
  newKey: Uint8Array;
  config: PiiTwinConfig;
}

/**
 * Writes the vault again under a new key, in one transaction: codes keep their numbers and values.
 * Run it with the service stopped. Source hashes cannot be made again without the notes, so the job
 * reads every note once more and regenerates its pair; exit records keep the fingerprints of the old key.
 * Returns how many values were encrypted again.
 */
export function rotateVaultKey({ path, key, newKey, config }: RotateKeyOptions): number {
  const old = deriveKeys(key);
  const next = deriveKeys(newKey);
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const check = db.prepare("SELECT value FROM meta WHERE key = 'key_check'").get() as { value: string } | undefined;
    if (check?.value !== fingerprint(old.fingerprint, "key-check")) throw new Error("The vault key does not match this vault");
    // Fingerprints of an older form could meet under the new key: they are brought up to date first.
    refreshIdentities(db, old, config);
    return transaction(db, () => {
      const codes = db.prepare("SELECT code, type, value, fingerprint FROM codes").all() as { code: string; type: string; value: Uint8Array; fingerprint: string }[];
      for (const row of codes) {
        const value = decrypt(old.encrypt, row.value, row.code);
        const id = row.fingerprint.startsWith(RETIRED) ? row.fingerprint : identityOf(next, config, row.type, value);
        db.prepare("UPDATE codes SET fingerprint = ?, value = ? WHERE code = ?").run(id, encrypt(next.encrypt, value, row.code), row.code);
      }
      const names = db.prepare("SELECT fingerprint, type, value, created_at FROM remembered ORDER BY rowid").all() as (RememberedRow & { created_at: string })[];
      db.exec("DELETE FROM remembered");
      for (const row of names) {
        const value = decrypt(old.encrypt, row.value, row.fingerprint);
        const id = identityOf(next, config, row.type, value);
        db.prepare("INSERT INTO remembered (fingerprint, type, value, created_at) VALUES (?, ?, ?, ?)").run(
          id, row.type, encrypt(next.encrypt, value, id), row.created_at);
      }
      // No pair matches its note any more: each is made again the first time it is read.
      db.exec("UPDATE pairs SET source_hash = ''; DELETE FROM meta WHERE key = 'job_cursor'");
      db.prepare("UPDATE meta SET value = ? WHERE key = 'key_check'").run(fingerprint(next.fingerprint, "key-check"));
      return codes.length + names.length;
    });
  } finally {
    db.close();
  }
}

type PairRow = {
  id: string;
  source_hash: string;
  text: string;
  spans: string;
  recognizer_version: string;
  config_version: string;
  created_at: string;
};

// The prompt is read only on request: listing the register never decrypts it.
const EXIT_COLUMNS = "id, created_at, status, prompt_hash, counts, labels, codes, bare_codes, provider, checked, stage, reason";

type ExitRow = {
  id: string;
  created_at: string;
  status: "success" | "error";
  prompt_hash: string | null;
  counts: string | null;
  labels: string | null;
  codes: string | null;
  provider: string | null;
  checked: string | null;
  bare_codes: string | null;
  stage: ExitStage | null;
  reason: string | null;
};

function toExit(row: ExitRow): ExitRecord {
  const record: ExitRecord = { id: row.id, createdAt: row.created_at, status: row.status };
  if (row.prompt_hash !== null) record.promptHash = row.prompt_hash;
  if (row.counts !== null) record.counts = JSON.parse(row.counts) as Record<string, number>;
  if (row.labels !== null) record.labels = JSON.parse(row.labels) as Record<string, number>;
  if (row.provider !== null) record.provider = row.provider;
  if (row.checked !== null) record.checked = JSON.parse(row.checked) as Record<string, number>;
  if (row.codes !== null) record.codes = JSON.parse(row.codes) as string[];
  if (row.bare_codes !== null) record.bareCodes = JSON.parse(row.bare_codes) as string[];
  if (row.stage !== null) record.stage = row.stage;
  if (row.reason !== null) record.reason = row.reason;
  return record;
}

type RememberedRow = {
  fingerprint: string;
  type: string;
  value: Uint8Array;
};

function toPair(row: PairRow): Pair {
  return {
    id: row.id,
    sourceHash: row.source_hash,
    text: seal(row.text),
    spans: JSON.parse(row.spans) as MaskedSpan[],
    versions: { recognizer: row.recognizer_version, config: row.config_version },
    createdAt: row.created_at,
  };
}

/**
 * Computes every fingerprint again when the form of values changed (a new release, phonePrefix, legal forms):
 * the same value written two ways keeps the oldest code, the other is retired.
 */
function refreshIdentities(db: DatabaseSync, keys: VaultKeys, config: PiiTwinConfig): void {
  const version = identityVersion(config);
  const row = db.prepare("SELECT value FROM meta WHERE key = 'identity_version'").get() as { value: string } | undefined;
  if (row?.value === version) return;
  transaction(db, () => {
    // Retired by an earlier change: the pairs that showed them have been made again since.
    db.prepare(`DELETE FROM codes WHERE fingerprint LIKE '${RETIRED}%'`).run();
    const codes = db.prepare("SELECT code, type, value FROM codes ORDER BY created_at, rowid").all() as { code: string; type: string; value: Uint8Array }[];
    db.prepare(`UPDATE codes SET fingerprint = '${RETIRED}' || code`).run();
    const kept = new Set<string>();
    for (const code of codes) {
      const id = identityOf(keys, config, code.type, decrypt(keys.encrypt, code.value, code.code));
      if (kept.has(id)) continue;
      kept.add(id);
      db.prepare("UPDATE codes SET fingerprint = ? WHERE code = ?").run(id, code.code);
    }
    // The fingerprint of a remembered name is part of its encryption: it is written again.
    const names = db.prepare("SELECT fingerprint, type, value, created_at FROM remembered ORDER BY rowid").all() as (RememberedRow & { created_at: string })[];
    db.exec("DELETE FROM remembered");
    for (const name of names) {
      const value = decrypt(keys.encrypt, name.value, name.fingerprint);
      const id = identityOf(keys, config, name.type, value);
      db.prepare("INSERT OR IGNORE INTO remembered (fingerprint, type, value, created_at) VALUES (?, ?, ?, ?)").run(
        id, name.type, encrypt(keys.encrypt, value, id), name.created_at);
    }
    db.prepare("INSERT INTO meta (key, value) VALUES ('identity_version', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(version);
  });
}

// With another key every fingerprint would differ and the same names would get new codes.
function checkKey(db: DatabaseSync, keys: VaultKeys): void {
  const check = fingerprint(keys.fingerprint, "key-check");
  const row = db.prepare("SELECT value FROM meta WHERE key = 'key_check'").get() as { value: string } | undefined;
  if (!row) db.prepare("INSERT INTO meta (key, value) VALUES ('key_check', ?)").run(check);
  else if (row.value !== check) throw new Error("The vault key does not match this vault");
}

/** Adds the columns a newer version needs to a table made by an older one: nothing is dropped or rewritten. */
function addColumns(db: DatabaseSync, table: string, columns: Record<string, string>): void {
  const present = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((column) => column.name));
  for (const [name, type] of Object.entries(columns)) {
    if (!present.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
}

/** Runs the work in one write transaction: other processes wait instead of reading half a change. */
function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

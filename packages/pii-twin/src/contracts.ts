import type { Protected } from "./protected.ts";
import type { Analysis, AnalyzeMode, EntityType, KnownName, Note, Pair, PairVersions } from "./types.ts";

/** Finds personal data in a text. */
export interface Recognizer {
  /** The version comes with the findings, so a pair always stores the one that made it. */
  analyze(text: string, options?: { mode?: AnalyzeMode; timeout?: number }): Promise<Analysis>;
  /** Current version of models and settings, to check the service at start. */
  version(): Promise<string>;
}

/** A coded value as the vault keeps it, for the project's own checks. */
export interface CodeEntry {
  code: string;
  type: EntityType;
  value: string;
  /** True if the library learned the name and searches it in every text. */
  remembered: boolean;
  /** ISO 8601 timestamp. */
  createdAt: string;
}

/** Stable codes for coded values, kept in the vault. */
export interface CodeStore {
  /** Returns the existing code for the value, or creates the next one; a registry value replaces the one shown. */
  codeFor(type: EntityType, value: string, options?: { fromRegistry?: boolean }): Promise<string>;
  /** Clear value of a code, to restore the AI answer. Undefined if unknown. */
  valueOf(code: string): Promise<string | undefined>;
  /** Deletes the code of a value; its number is never given again. False if there was none. */
  forget(type: EntityType, value: string): Promise<boolean>;
  /** Codes with their values in clear, newest first: only for the project's backend, never for the AI service. */
  list(options?: { limit?: number; offset?: number }): Promise<CodeEntry[]>;
}

/** Protected pairs, kept in the vault. */
export interface PairStore {
  get(id: string): Promise<Pair | undefined>;
  save(pair: Pair): Promise<void>;
  /** Ids of pairs made with other versions, to regenerate. */
  outdated(current: PairVersions, limit: number): Promise<string[]>;
  /** For notes deleted in the project. False if there was no pair. */
  delete(id: string): Promise<boolean>;
  /** Most recently made first. */
  list(options?: { limit?: number; offset?: number }): Promise<Pair[]>;
  /** Ids of the pairs in order, after the given one: to go through them all a few at a time. */
  ids(options: { after?: string; limit: number }): Promise<string[]>;
  /** All pairs, and those made with the current versions: without decrypting them. */
  count(current: PairVersions): Promise<{ total: number; current: number }>;
}

/** Where the job stopped reading the notes, kept across restarts. */
export interface CursorStore {
  get(): Promise<string | undefined>;
  set(cursor: string | undefined): Promise<void>;
}

/** Notes the job could not protect: it tries them again at every round. */
export interface FailedNotes {
  /** Ids, oldest failure first. */
  list(): Promise<string[]>;
  add(id: string, reason: string): Promise<void>;
  /** False if the note was not there. */
  remove(id: string): Promise<boolean>;
}

/** Where a passage through the gate stopped. */
export type ExitStage = "closed" | "protect" | "check" | "provider";

/** One passage through the gate: numbers, codes and a fingerprint, never values. */
export interface ExitRecord {
  id: string;
  /** ISO 8601 timestamp. */
  createdAt: string;
  status: "success" | "error";
  /** Keyed hash of the prompt sent: verifies a sending without keeping it. */
  promptHash?: string;
  /** Codes and labels sent, by type. */
  counts?: Record<EntityType, number>;
  /** Labels alone, by type: the rest of counts are codes. */
  labels?: Record<EntityType, number>;
  /** Name of the AI service it went to. */
  provider?: string;
  /** Values the final check covered by type: missed by the pairs and the question, caught before leaving. */
  checked?: Record<EntityType, number>;
  /** Codes sent in brackets: only these are put back in the answer. */
  codes?: string[];
  /** Codes that count also without brackets: sent, and never plain text in the prompt. */
  bareCodes?: string[];
  stage?: ExitStage;
  reason?: string;
}

/** Register of what left through the gate, kept in the vault. */
export interface ExitLog {
  /** Records a prompt the AI service accepted; returns the record id. */
  sent(entry: {
    prompt: string;
    counts: Record<EntityType, number>;
    labels: Record<EntityType, number>;
    codes: string[];
    bareCodes: string[];
    provider?: string;
    checked?: Record<EntityType, number>;
  }): Promise<string>;
  /** Records a passage that stopped before or at the AI service; the prompt when it was ready. */
  failed(entry: { stage: ExitStage; reason: string; prompt?: string; provider?: string; checked?: Record<EntityType, number> }): Promise<string>;
  get(id: string): Promise<ExitRecord | undefined>;
  /** The protected prompt of a passage, kept encrypted; undefined if none was ready. */
  prompt(id: string): Promise<Protected | undefined>;
  /** Most recent first. */
  list(options?: { limit?: number; offset?: number }): Promise<ExitRecord[]>;
  /** Deletes the records older than the ISO 8601 timestamp; their answers can no longer be revealed. Returns how many. */
  prune(before: string): Promise<number>;
}

/** Notes of the adopting project, implemented by its adapter. */
export interface NoteSource {
  get(id: string): Promise<Note | undefined>;
  /** Notes changed after the cursor, oldest first. */
  changedSince(
    cursor: string | undefined,
    limit: number,
  ): Promise<{ notes: Note[]; cursor: string | undefined }>;
  /** Which of these ids still exist, in one query: pairs of the others are deleted. Without it, each note is read. */
  existing?(ids: readonly string[]): Promise<string[]>;
}

/** Registry of the adopting project, read only: names to find and words never masked. Both may change. */
export interface NameSource {
  names(): Promise<KnownName[]>;
  allowList(): Promise<string[]>;
}

/** Names remembered by the library, kept in the vault. */
export interface RememberedNames {
  list(): Promise<KnownName[]>;
  add(name: KnownName): Promise<void>;
  /** False if the name was not remembered. */
  remove(name: KnownName): Promise<boolean>;
}

/** External AI service: accepts only protected text. */
export interface Provider {
  /** Shown in the exit register, e.g. "claude" or "mock". */
  name?: string;
  complete(prompt: Protected): Promise<string>;
}

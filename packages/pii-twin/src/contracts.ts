import type { Protected } from "./protected.ts";
import type { Analysis, AnalyzeMode, EntityType, KnownName, Note, Pair, PairVersions } from "./types.ts";

/** Finds personal data in a text. */
export interface Recognizer {
  /** The version comes with the findings, so a pair always stores the one that made it. */
  analyze(text: string, options?: { mode?: AnalyzeMode; timeout?: number }): Promise<Analysis>;
  /** Current version of models and settings, to check the service at start. */
  version(): Promise<string>;
}

/** Stable codes for coded values, kept in the vault. */
export interface CodeStore {
  /** Returns the existing code for the value, or creates the next one; a registry value replaces the one shown. */
  codeFor(type: EntityType, value: string, options?: { fromRegistry?: boolean }): Promise<string>;
  /** Clear value of a code, to restore the AI answer. Undefined if unknown. */
  valueOf(code: string): Promise<string | undefined>;
  /** Deletes the code of a value; its number is never given again. False if there was none. */
  forget(type: EntityType, value: string): Promise<boolean>;
}

/** Protected pairs, kept in the vault. */
export interface PairStore {
  get(id: string): Promise<Pair | undefined>;
  save(pair: Pair): Promise<void>;
  /** Ids of pairs made with other versions, to regenerate. */
  outdated(current: PairVersions, limit: number): Promise<string[]>;
  /** For notes deleted in the project. False if there was no pair. */
  delete(id: string): Promise<boolean>;
}

/** Where the job stopped reading the notes, kept across restarts. */
export interface CursorStore {
  get(): Promise<string | undefined>;
  set(cursor: string | undefined): Promise<void>;
}

/** Notes of the adopting project, implemented by its adapter. */
export interface NoteSource {
  get(id: string): Promise<Note | undefined>;
  /** Notes changed after the cursor, oldest first. */
  changedSince(
    cursor: string | undefined,
    limit: number,
  ): Promise<{ notes: Note[]; cursor: string | undefined }>;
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
  complete(prompt: Protected): Promise<string>;
}

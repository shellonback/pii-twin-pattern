import type { Protected } from "./protected.ts";
import type { EntityType, Finding, KnownName, Note, Pair, PairVersions } from "./types.ts";

/** Finds personal data in a text. */
export interface Recognizer {
  analyze(text: string): Promise<Finding[]>;
  /** Version of models and settings: stored in every pair. */
  version(): Promise<string>;
}

/** Stable codes for coded values, kept in the vault. */
export interface CodeStore {
  /** Returns the existing code for the value, or creates the next one. */
  codeFor(type: EntityType, value: string): Promise<string>;
  /** Clear value of a code, to restore the AI answer. Undefined if unknown. */
  valueOf(code: string): Promise<string | undefined>;
}

/** Protected pairs, kept in the vault. */
export interface PairStore {
  get(id: string): Promise<Pair | undefined>;
  save(pair: Pair): Promise<void>;
  /** Ids of pairs made with other versions, to regenerate. */
  outdated(current: PairVersions, limit: number): Promise<string[]>;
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

/** Names known to the project, plus those remembered by the library. */
export interface NameRegistry {
  names(): Promise<KnownName[]>;
  /** Adds a name found with high confidence. */
  remember(name: KnownName): Promise<void>;
}

/** External AI service: accepts only protected text. */
export interface Provider {
  complete(prompt: Protected): Promise<string>;
}

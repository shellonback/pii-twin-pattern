import type { Protected } from "./protected.ts";

/** Entity type: any string, so each project can add its own. */
export type EntityType = string;

/** Common type names; a project can use any other. */
export const EntityTypes = {
  PERSON: "PERSON",
  /** A single word found as a person: less sure, so it codes the name, not the person. */
  NAME: "NAME",
  COMPANY: "COMPANY",
  LOCATION: "LOCATION",
  ADDRESS: "ADDRESS",
  EMAIL: "EMAIL",
  PHONE: "PHONE",
} as const;

/** Who found an entity: the project dictionary or a named recognizer (model or pattern). */
export type FindingSource = "dictionary" | `recognizer:${string}`;

/** Personal data found in a text, as character offsets [start, end). */
export interface Finding {
  start: number;
  end: number;
  type: EntityType;
  /** Confidence from 0 to 1. */
  score: number;
  source: FindingSource;
  /** Known value it stands for, when the text shows a variant (e.g. a company without its legal form). */
  value?: string;
}

/** "full" runs models and patterns; "patterns" only the patterns, for the final check before sending. */
export type AnalyzeMode = "full" | "patterns";

/** Findings of the recognizer, with the version that produced them. */
export interface Analysis {
  version: string;
  /** Sources used, with the types each can give: a model that knows a type but missed it disagrees. */
  recognizers: Readonly<Record<string, readonly EntityType[]>>;
  /** Sources that are rules: a value they find is certain. The others are models, which estimate. */
  rules?: readonly string[];
  findings: Finding[];
}

/** How a finding is handled: a stable code ([[PERSON_14]]), a plain label ([EMAIL]) or left in clear. */
export type Treatment = "code" | "label" | "keep";

/** A replaced span inside the protected text: never the clear value. */
export interface MaskedSpan {
  start: number;
  end: number;
  type: EntityType;
  replacement: string;
  score: number;
  /** Where the value was in the original text, e.g. to highlight it in the note; missing in pairs made before 0.2. */
  sourceStart?: number;
  sourceEnd?: number;
}

/** Versions that produced a pair: when one changes, the pair is regenerated. */
export interface PairVersions {
  recognizer: string;
  config: string;
}

/** Protected twin of a source note. */
export interface Pair {
  /** Id of the source note. */
  id: string;
  /** HMAC of the source text, to notice when the note changes. */
  sourceHash: string;
  text: Protected;
  spans: MaskedSpan[];
  versions: PairVersions;
  /** ISO 8601 timestamp. */
  createdAt: string;
}

/** A note read from the adopting project's database. */
export interface Note {
  id: string;
  text: string;
  /** ISO 8601 timestamp. */
  updatedAt: string;
}

/** A name known to the project, matched by the dictionary. */
export interface KnownName {
  value: string;
  type: EntityType;
}

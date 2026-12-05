import type { PiiTwinConfig } from "./config.ts";
import { EntityTypes, type Finding, type KnownName } from "./types.ts";

// Letters that Unicode does not split into base letter + accent.
const EXTRA_FOLDS: Readonly<Record<string, string>> = { ø: "o", ł: "l", đ: "d", ð: "d", þ: "th", æ: "ae", œ: "oe", ß: "ss" };

/** Text in folded form (lower case, no accents), with the original offset of each folded character. */
interface Folded {
  text: string;
  offsets: number[];
}

/** One character folded: "É" → "e", "ß" → "ss". */
function foldChar(char: string): string {
  const lower = char.toLowerCase();
  return EXTRA_FOLDS[lower] ?? lower.normalize("NFD").replace(/\p{M}/gu, "");
}

/** Lower case without accents, so "Zoë" and "ZOE" compare equal. */
export function fold(text: string): string {
  return foldWithOffsets(text).text;
}

function foldWithOffsets(text: string): Folded {
  let folded = "";
  const offsets: number[] = [];
  let index = 0;
  for (const char of text) {
    const part = foldChar(char);
    folded += part;
    for (let i = 0; i < part.length; i++) offsets.push(index);
    index += char.length;
  }
  offsets.push(index);
  return { text: folded, offsets };
}

/** Folded text with every run of white space as one space: a name split by a line break or two spaces is still found. */
function foldSpaced(text: string): Folded {
  const source = foldWithOffsets(text);
  let spaced = "";
  const offsets: number[] = [];
  let inSpace = false;
  for (let i = 0; i < source.text.length; i++) {
    const space = /\s/u.test(source.text[i]!);
    if (space && inSpace) continue;
    inSpace = space;
    spaced += space ? " " : source.text[i]!;
    offsets.push(source.offsets[i]!);
  }
  offsets.push(source.offsets[source.text.length]!);
  return { text: spaced, offsets };
}

/** The name without a trailing legal form: "Bluefin Logistics Ltd." → "Bluefin Logistics". */
export function stripLegalForm(name: string, legalForms: readonly string[]): string {
  for (const form of [...legalForms].sort((a, b) => b.length - a.length)) {
    const pattern = [...form.replaceAll(".", "")].map(escapeRegExp).join("\\.?");
    const match = new RegExp(`^(.*?)[\\s,]+${pattern}\\.?$`, "iu").exec(name.trim());
    if (match?.[1]) return match[1].trim();
  }
  return name.trim();
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const isWordChar = (char: string | undefined): boolean => char !== undefined && /[\p{L}\p{N}]/u.test(char);
const isUpper = (char: string | undefined): boolean => char !== undefined && char !== char.toLowerCase();

/** A form of a known name, ready to search: folded, with or without the legal form. */
interface Variant {
  needle: string;
  singleWord: boolean;
}

/** Known names prepared once, then searched in every text. */
export interface Dictionary {
  /** Finds the known names in a text, also without legal form, case or accents. */
  find(text: string): Finding[];
  /** Adds or updates a name: only the new name is prepared. */
  add(name: KnownName): void;
  remove(name: KnownName): void;
  readonly size: number;
}

/** Prepares the project's known names once, usually when the service starts. */
export function buildDictionary(names: readonly KnownName[], config: PiiTwinConfig): Dictionary {
  const allowed = new Set(config.allowList.map((word) => foldSpaced(word.trim()).text));
  const entries = new Map<string, { name: KnownName; variants: Variant[] }>();
  const keyOf = (name: KnownName): string => `${name.type}\u0000${name.value.trim()}`;

  const prepare = (name: KnownName): Variant[] => {
    const forms = new Set([name.value.trim()]);
    // Only companies have a legal form: other names stay as they are.
    if (name.type === EntityTypes.COMPANY) forms.add(stripLegalForm(name.value, config.legalForms));
    const variants: Variant[] = [];
    for (const form of forms) {
      const needle = foldSpaced(form).text;
      if (needle && !allowed.has(needle)) variants.push({ needle, singleWord: !/\s/u.test(form) });
    }
    return variants;
  };

  const dictionary: Dictionary = {
    add(name) {
      const variants = prepare(name);
      if (variants.length > 0) entries.set(keyOf(name), { name, variants });
    },
    remove(name) {
      entries.delete(keyOf(name));
    },
    get size() {
      return entries.size;
    },
    find(text) {
      const source = foldSpaced(text);
      const candidates: Finding[] = [];
      for (const { name, variants } of entries.values()) {
        for (const { needle, singleWord } of variants) {
          for (let at = source.text.indexOf(needle); at !== -1; at = source.text.indexOf(needle, at + 1)) {
            const endFold = at + needle.length;
            if (isWordChar(source.text[at - 1]) || isWordChar(source.text[endFold])) continue;
            const start = source.offsets[at] ?? 0;
            const end = source.offsets[endFold] ?? text.length;
            // A one-word name is also a common word: it counts only when capitalized.
            if (singleWord && !isUpper(text[start])) continue;
            candidates.push({ start, end, type: name.type, score: 1, source: "dictionary", value: name.value });
          }
        }
      }
      return keepLongest(candidates);
    },
  };
  for (const name of names) dictionary.add(name);
  return dictionary;
}

/** Where names overlap, the longest wins: "Emma Clarke" over "Emma". */
function keepLongest(candidates: Finding[]): Finding[] {
  const kept: Finding[] = [];
  const byLength = [...candidates].sort((a, b) => b.end - b.start - (a.end - a.start) || a.start - b.start);
  for (const candidate of byLength) {
    if (kept.every((other) => candidate.end <= other.start || candidate.start >= other.end)) kept.push(candidate);
  }
  return kept.sort((a, b) => a.start - b.start);
}

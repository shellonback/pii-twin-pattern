import { treatmentOf, type PiiTwinConfig } from "./config.ts";
import type { CodeStore, Recognizer } from "./contracts.ts";
import { fold, type Dictionary } from "./dictionary.ts";
import { seal, type Protected } from "./protected.ts";
import type { Analysis, AnalyzeMode, EntityType, Finding, KnownName, MaskedSpan, Treatment } from "./types.ts";

/** One stretch of text after merging every finding that touches it. */
export interface MergedFinding {
  start: number;
  end: number;
  type: EntityType;
  /** Highest confidence among the findings: decides covering. */
  score: number;
  /** Best rule that found the type, else lowest confidence among the models that know it: decides the code. */
  agreement: number;
  treatment: Treatment;
  /** Value to code: the registry one when the dictionary matched the whole stretch. */
  value: string;
  fromRegistry: boolean;
}

export interface Protection {
  text: Protected;
  spans: MaskedSpan[];
  /** Version of the recognizer that gave the findings. */
  version: string;
  /** New names coded with full agreement: the caller adds them to registry and dictionary. */
  remember: KnownName[];
}

export interface Protector {
  /** "full" for the pairs; "patterns" for the final check before sending. */
  /** The timeout, in milliseconds, replaces the recognizer's one for this call. */
  protect(text: string, options?: { mode?: AnalyzeMode; timeout?: number }): Promise<Protection>;
}

export interface ProtectorOptions {
  config: PiiTwinConfig;
  dictionary: Dictionary;
  recognizer: Recognizer;
  codes: CodeStore;
}

// When findings of different types overlap, the most protective treatment wins.
const PROTECTION: Record<Treatment, number> = { code: 2, label: 1, keep: 0 };

/** Replaces personal data with codes and labels; if the recognizer fails, nothing is returned. */
export function createProtector({ config, dictionary, recognizer, codes }: ProtectorOptions): Protector {
  return {
    async protect(text, { mode = "full", timeout } = {}) {
      const analysis = await recognizer.analyze(text, timeout === undefined ? { mode } : { mode, timeout });
      const merged = mergeFindings(text, [...dictionary.find(text), ...analysis.findings], analysis.recognizers, config, analysis.rules);
      const spans: MaskedSpan[] = [];
      const remember = new Map<string, KnownName>();
      let output = "";
      let position = 0;
      for (const item of merged) {
        if (item.treatment === "keep") continue;
        const replacement =
          item.treatment === "code"
            ? `[[${await codes.codeFor(item.type, item.value, { fromRegistry: item.fromRegistry })}]]`
            : `[${item.type}]`;
        output += text.slice(position, item.start);
        spans.push({
          start: output.length, end: output.length + replacement.length, type: item.type, replacement, score: item.score,
          sourceStart: item.start, sourceEnd: item.end,
        });
        output += replacement;
        position = item.end;
        if (item.treatment === "code" && !item.fromRegistry && wordCount(item.value) >= config.rememberMinWords) {
          remember.set(`${item.type}\u0000${fold(item.value)}`, { value: item.value, type: item.type });
        }
      }
      output += text.slice(position);
      return { text: seal(output), spans, version: analysis.version, remember: [...remember.values()] };
    },
  };
}

/** Merges overlapping findings into one stretch each, so no piece found by anyone stays in clear. */
export function mergeFindings(
  text: string,
  findings: readonly Finding[],
  recognizers: Analysis["recognizers"],
  config: PiiTwinConfig,
  rules: readonly string[] = [],
): MergedFinding[] {
  const allowed = new Set(config.allowList.map((word) => fold(word.trim())));
  const covering = findings.filter((f) => f.score >= config.thresholds.cover).sort((a, b) => a.start - b.start || b.end - a.end);
  const groups: Finding[][] = [];
  let groupEnd = -1;
  for (const finding of covering) {
    const last = groups.at(-1);
    if (last && finding.start < groupEnd) last.push(finding);
    else groups.push([finding]);
    groupEnd = Math.max(groupEnd, finding.end);
  }
  const certain = new Set(rules);
  const merged = groups.map((group) => mergeGroup(text, group, recognizers, config, allowed, certain));
  // The same value in the same text gets the same code everywhere, also where the model was less sure.
  const coded = new Set(merged.filter((m) => m.treatment === "code").map((m) => `${m.type}\u0000${fold(m.value)}`));
  for (const item of merged) {
    if (item.treatment === "label" && coded.has(`${item.type}\u0000${fold(item.value)}`)) item.treatment = "code";
  }
  return merged;
}

function mergeGroup(
  text: string,
  group: Finding[],
  recognizers: Analysis["recognizers"],
  config: PiiTwinConfig,
  allowed: Set<string>,
  rules: Set<string>,
): MergedFinding {
  const start = Math.min(...group.map((f) => f.start));
  const end = Math.max(...group.map((f) => f.end));
  const shown = text.slice(start, end);
  const score = Math.max(...group.map((f) => f.score));
  const type = pickType(group, config, start, end);
  const base = { start, end, type, score };
  // Every finding here passed the cover threshold: "ignore" cannot come back, label is the safe fallback.
  const treat = (agreement: number): Treatment => {
    const treatment = treatmentOf({ type, score, agreement }, config);
    return treatment === "ignore" ? "label" : treatment;
  };

  // Words of the allow list stay in clear, whoever found them.
  if (allowed.has(fold(shown.trim()))) return { ...base, agreement: 0, treatment: "keep", value: shown, fromRegistry: false };

  // A known name matched exactly keeps its registry value and needs no agreement.
  const known = group.find((f) => f.source === "dictionary" && f.type === type && f.start === start && f.end === end);
  if (known) {
    return { ...base, agreement: 1, treatment: treat(1), value: known.value ?? shown, fromRegistry: true };
  }

  const agreement = agreementOf(group, type, recognizers, rules);
  // The findings of this type do not cover the whole stretch: a code would keep, and remember, a value no one saw.
  // It gets a label, of the type that does cover it all when there is one ("[EMAIL]" for an email with a company inside).
  const whole = (f: Finding) => f.start === start && f.end === end;
  if (!coversAll(group.filter((f) => f.type === type), start, end)) {
    const covering = group.find((f) => whole(f) && (config.types[f.type] ?? "label") !== "keep")?.type ?? type;
    const treatment = treat(agreement) === "keep" ? "keep" : "label";
    return { ...base, type: treatment === "keep" ? type : covering, agreement, treatment, value: shown, fromRegistry: false };
  }
  // One word alone is less sure: "Noah" codes the name, not the person "Noah Fischer".
  const narrowed = wordCount(shown) === 1 ? config.singleWordTypes[type] : undefined;
  if (narrowed) {
    const treatment = treatmentOf({ type: narrowed, score, agreement }, config);
    return { ...base, type: narrowed, agreement, treatment: treatment === "ignore" ? "label" : treatment, value: shown, fromRegistry: false };
  }
  return { ...base, agreement, treatment: treat(agreement), value: shown, fromRegistry: false };
}

/** True if the findings, overlapping one another, go from start to end without a gap. */
function coversAll(findings: Finding[], start: number, end: number): boolean {
  let reach = start;
  for (const finding of [...findings].sort((a, b) => a.start - b.start)) {
    if (finding.start > start && finding.start >= reach) return false;
    reach = Math.max(reach, finding.end);
  }
  return findings.some((f) => f.start === start) && reach === end;
}

function wordCount(text: string): number {
  return text.trim().split(/\s+/u).filter(Boolean).length;
}

/** The type that covers the whole stretch; then the most protective; then the full one over its one-word form; then the dictionary's; then the most confident. */
function pickType(group: Finding[], config: PiiTwinConfig, start: number, end: number): EntityType {
  // A name inside an email, a site or an address does not split it.
  const whole = (type: EntityType) =>
    config.types[type] !== "keep" && coversAll(group.filter((f) => f.type === type), start, end) ? 1 : 0;
  const rank = (type: EntityType) => PROTECTION[config.types[type] ?? "label"];
  const reduced = new Set(Object.values(config.singleWordTypes));
  const full = (type: EntityType) => (reduced.has(type) ? 0 : 1);
  const best = (type: EntityType) => Math.max(...group.filter((f) => f.type === type).map((f) => f.score));
  const fromDictionary = (type: EntityType) => (group.some((f) => f.type === type && f.source === "dictionary") ? 1 : 0);
  const types = [...new Set(group.map((f) => f.type))];
  types.sort((a, b) => whole(b) - whole(a) || rank(b) - rank(a) || full(b) - full(a) || fromDictionary(b) - fromDictionary(a) || best(b) - best(a));
  return types[0]!;
}

/** A rule that found the type is certain; otherwise the lowest confidence among the models that declare it, one that missed counting 0. */
function agreementOf(group: Finding[], type: EntityType, recognizers: Analysis["recognizers"], rules: Set<string>): number {
  const ruled = group.filter((f) => f.type === type && rules.has(f.source)).map((f) => f.score);
  if (ruled.length > 0) return Math.max(...ruled);
  const sources = Object.entries(recognizers)
    .filter(([source, types]) => types.includes(type) && !rules.has(source))
    .map(([source]) => source);
  if (sources.length === 0) return 0;
  return Math.min(
    ...sources.map((source) => Math.max(0, ...group.filter((f) => f.source === source && f.type === type).map((f) => f.score))),
  );
}

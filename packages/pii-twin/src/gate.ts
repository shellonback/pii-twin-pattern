import type { PiiTwinConfig } from "./config.ts";
import type { CodeStore, ExitLog, ExitStage, Provider } from "./contracts.ts";
import { VaultIntegrityError } from "./crypto.ts";
import { fold } from "./dictionary.ts";
import type { Protected } from "./protected.ts";
import type { Logger, Twin } from "./twin.ts";
import type { MaskedSpan } from "./types.ts";

/** Milliseconds between attempts to reopen, failures before the log turns to error, and the question timeout. */
export interface GateRetry {
  every: number;
  warnAfter: number;
  questionTimeout: number;
}

// The question runs the models, but a user is waiting: 10 s instead of the job's 60 s.
export const DEFAULT_RETRY: GateRetry = { every: 60_000, warnAfter: 3, questionTimeout: 10_000 };

export interface GateOptions {
  twin: Twin;
  codes: CodeStore;
  /** Register of what left: usually the vault's. */
  exits: ExitLog;
  provider: Provider;
  config: PiiTwinConfig;
  /** The project's instructions to the AI service; they pass the final check too. */
  instructions?: string;
  logger?: Logger;
  retry?: Partial<GateRetry>;
  /** What the final check does with values nobody covered before: "cover" them and send (default), or "block" the sending. */
  finalCheck?: FinalCheck;
}

export type FinalCheck = "cover" | "block";

export interface GateStatus {
  open: boolean;
  /** Why it is closed. */
  reason?: string;
  /** ISO 8601 timestamp of the closing. */
  since?: string;
  /** Failed attempts to reopen. */
  failures: number;
  /** Security problems are not retried: they need the right key and a restart. */
  retrying: boolean;
}

export interface GateAnswer {
  /** The answer with the values back in clear. */
  answer: string;
  /** What was sent: only codes and labels. */
  prompt: Protected;
  /** Id of the record in the exit register. */
  exit: string;
}

export interface Gate {
  /**
   * Protects the question, adds the notes' pairs, checks everything and sends it; the answer comes back in clear.
   * If the protection fails nothing is sent: the gate closes (GateClosedError) when a service is down,
   * otherwise only this request fails, with the error of the protection.
   */
  ask(question: string, options?: { notes?: readonly string[] }): Promise<GateAnswer>;
  /** Puts back the values of an answer that arrives later, checked against the record of its sending. */
  reveal(answer: string, exit: string): Promise<string>;
  status(): GateStatus;
  /** Stops the attempts to reopen. */
  close(): void;
}

/** The final check found values not protected before: with finalCheck "block" nothing leaves, the gate stays open. */
export class FinalCheckError extends Error {
  /** Values found, by type. */
  readonly checked: Record<string, number>;

  constructor(checked: Record<string, number>) {
    const total = Object.values(checked).reduce((sum, n) => sum + n, 0);
    super(`Final check found ${total} values not protected before sending`);
    this.name = "FinalCheckError";
    this.checked = checked;
  }
}

/** Nothing leaves while the gate is closed. */
export class GateClosedError extends Error {
  constructor(reason: string, options?: { cause?: unknown }) {
    super(`PII Twin gate is closed: ${reason}`, options);
    this.name = "GateClosedError";
  }
}

const CODE_IN_TEXT = /\[\[([A-Z][A-Z0-9_]*_\d+)\]\]/g;
const MASK_IN_TEXT = /\[\[([A-Z][A-Z0-9_]*)_\d+\]\]|\[([A-Z][A-Z0-9_]*)\]/g;
const BARE_CODE = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_\d+\b/g;
// Brackets single or double, with spaces, "-", "_" or nothing before the number; or a bare upper-case code.
const CODE_IN_ANSWER = /\[{1,2}\s*([A-Za-z][A-Za-z _-]*?)[\s_-]*(\d+)\s*\]{1,2}|\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*)_(\d+)\b/g;
const CODE_NOTICE = "Values in [[double brackets]] are hidden: write them exactly as given.";

/** The only way out to the external service. */
export function createGate(options: GateOptions): Gate {
  const { twin, codes, exits, provider, config } = options;
  const logger = options.logger ?? console;
  const retry = { ...DEFAULT_RETRY, ...options.retry };
  const finalCheck = options.finalCheck ?? "cover";
  if (finalCheck !== "cover" && finalCheck !== "block") throw new RangeError(`Invalid finalCheck: ${String(finalCheck)}`);
  for (const [name, value] of Object.entries(retry)) {
    if (!(Number.isInteger(value) && value > 0)) throw new RangeError(`Invalid ${name}: ${value}`);
  }

  let closed: { reason: string; since: string; failures: number; retrying: boolean } | undefined;
  let timer: NodeJS.Timeout | undefined;

  function shut(error: unknown): GateClosedError {
    const security = error instanceof VaultIntegrityError;
    const reason = error instanceof Error ? error.message : String(error);
    if (!closed || (security && closed.retrying)) {
      closed = { reason, since: new Date().toISOString(), failures: 0, retrying: !security };
      if (security) {
        clearInterval(timer);
        logger.error(`Gate closed, no retries: ${reason}. Fix the key or the vault, then restart`);
      } else {
        logger.warn(`Gate closed: ${reason}. Retrying every ${retry.every / 1000} s`);
        timer = setInterval(() => void reopen(), retry.every);
      }
    }
    return new GateClosedError(closed.reason, { cause: error });
  }

  /** After a failed protection: the gate closes only if a service is down; a single bad request fails alone. */
  async function refused(error: unknown): Promise<unknown> {
    if (error instanceof VaultIntegrityError) return shut(error);
    try {
      // The same check that reopens the gate: recognizer, project registry and vault all answer.
      await twin.refresh();
    } catch (down) {
      return shut(down instanceof VaultIntegrityError ? down : error);
    }
    return error;
  }

  async function reopen(): Promise<void> {
    const state = closed;
    if (!state?.retrying) return;
    try {
      // A refresh touches recognizer, project registry and vault: if it works, all three answer.
      await twin.refresh();
      clearInterval(timer);
      logger.info(`Gate open again after ${state.failures + 1} attempts`);
      closed = undefined;
    } catch (error) {
      if (error instanceof VaultIntegrityError) {
        shut(error);
        return;
      }
      state.failures++;
      state.reason = error instanceof Error ? error.message : String(error);
      const message = `Gate still closed after ${state.failures} attempts: ${state.reason}`;
      if (state.failures >= retry.warnAfter) logger.error(message);
      else logger.warn(message);
    }
  }

  /** Lines that tell the AI a one-word name may be a person in the same prompt; only codes, never values. */
  function legendOf(text: string, values: Map<string, string>): string[] {
    // NAME is the one-word form of PERSON: a NAME, or a one-word PERSON, may be a longer PERSON.
    const fullOf = new Map<string, Set<string>>();
    for (const [full, reduced] of Object.entries(config.singleWordTypes)) {
      (fullOf.get(reduced) ?? fullOf.set(reduced, new Set()).get(reduced)!).add(full);
      (fullOf.get(full) ?? fullOf.set(full, new Set()).get(full)!).add(full);
    }
    const words = (value: string) => fold(value).split(/\s+/u).filter(Boolean);
    const found = [...new Set([...text.matchAll(CODE_IN_TEXT)].map((match) => match[1]!))];
    const lines: string[] = [];
    for (const code of found) {
      const value = values.get(code);
      const targets = fullOf.get(typeOf(code));
      if (value === undefined || !targets || words(value).length !== 1) continue;
      const word = words(value)[0]!;
      const matches = found.filter((other) => {
        const otherValue = values.get(other);
        return other !== code && otherValue !== undefined && targets.has(typeOf(other)) && words(otherValue).length > 1 && words(otherValue).includes(word);
      });
      if (matches.length > 0) lines.push(`[[${code}]] may refer to ${matches.map((m) => `[[${m}]]`).join(" or ")}.`);
    }
    return lines;
  }

  /** Adds the codes the protection put in a text: only these stand for a value in this sending. */
  function issue(spans: readonly MaskedSpan[], issued: Set<string>): void {
    for (const { replacement } of spans) {
      const code = /^\[\[(.+)\]\]$/.exec(replacement)?.[1];
      if (code !== undefined) issued.add(code);
    }
  }

  async function valuesOf(text: string, issued: ReadonlySet<string>): Promise<Map<string, string>> {
    const values = new Map<string, string>();
    for (const [, code] of text.matchAll(CODE_IN_TEXT)) {
      if (values.has(code!) || !issued.has(code!)) continue;
      const value = await codes.valueOf(code!);
      if (value !== undefined) values.set(code!, value);
    }
    return values;
  }

  /** Records a passage that stopped; a failing register is logged, never hidden. */
  async function failed(stage: ExitStage, error: unknown, prompt?: string, checked?: Record<string, number>): Promise<void> {
    const reason = error instanceof Error ? error.message : String(error);
    const entry = {
      stage, reason, ...(prompt === undefined ? {} : { prompt }), ...(provider.name ? { provider: provider.name } : {}),
      ...(checked ? { checked } : {}),
    };
    await exits.failed(entry).catch((logError: unknown) =>
      logger.error(`Exit register failed: ${logError instanceof Error ? logError.message : String(logError)}`));
  }

  /** Numbers, codes and fingerprint of a prompt: what the register keeps. */
  function receipt(prompt: string, issued: ReadonlySet<string>) {
    // A code counts once per value, like "2 people"; a label has no value, so each one counts.
    const counts: Record<string, number> = {};
    const labels: Record<string, number> = {};
    const seen = new Set<string>();
    for (const match of prompt.matchAll(MASK_IN_TEXT)) {
      if (match[1] !== undefined && (seen.has(match[0]) || !issued.has(match[0].slice(2, -2)))) continue;
      seen.add(match[0]);
      const type = match[1] ?? match[2]!;
      counts[type] = (counts[type] ?? 0) + 1;
      if (match[2] !== undefined) labels[type] = (labels[type] ?? 0) + 1;
    }
    // A code somebody typed in a question or a note was not put there by the protection: it is plain text,
    // never recorded and never revealed, or anyone could read the code table by asking for its codes.
    const sentCodes = [...new Set([...prompt.matchAll(CODE_IN_TEXT)].map((match) => match[1]!))].filter((code) => issued.has(code));
    // A bare code already written in the prompt is plain text (e.g. a user named PERSON_3), not a code.
    const literal = new Set(prompt.replace(CODE_IN_TEXT, " ").match(BARE_CODE) ?? []);
    const bareCodes = sentCodes.filter((code) => !literal.has(code));
    return { prompt, counts, labels, codes: sentCodes, bareCodes, ...(provider.name ? { provider: provider.name } : {}) };
  }

  /** Puts back only the codes of the record; anything else stays as written. */
  async function reveal(answer: string, exit: string): Promise<string> {
    const record = await exits.get(exit);
    if (record?.status !== "success") throw new Error("No successful sending with this exit id");
    const inBrackets = new Set(record.codes);
    const bare = new Set(record.bareCodes);
    let output = "";
    let position = 0;
    for (const match of answer.matchAll(CODE_IN_ANSWER)) {
      const isBare = match[3] !== undefined;
      const type = isBare ? match[3]! : match[1]!.trim().toUpperCase().replace(/[\s-]+/gu, "_");
      const code = `${type}_${Number(isBare ? match[4] : match[2])}`;
      if (!(isBare ? bare : inBrackets).has(code)) continue;
      const value = await codes.valueOf(code);
      if (value === undefined) continue;
      output += answer.slice(position, match.index) + value;
      position = match.index + match[0].length;
    }
    return output + answer.slice(position);
  }

  return {
    async ask(question, { notes = [] } = {}) {
      if (closed) {
        await failed("closed", closed.reason);
        throw new GateClosedError(closed.reason);
      }
      let prompt: Protected;
      let checkedTypes: Record<string, number> = {};
      const issued = new Set<string>();
      try {
        // Not ready yet: one refresh now, so the gate opens at once or closes with the real reason.
        if (!twin.ready()) await twin.refresh();
        // The question is new text, never seen by the job: it runs the models like a note.
        const asked = await twin.protect(question, { mode: "full", timeout: retry.questionTimeout });
        issue(asked.spans, issued);
        const pairs = [];
        for (const id of notes) {
          const pair = await twin.pair(id);
          if (!pair) continue;
          pairs.push(pair.text);
          issue(pair.spans, issued);
        }
        const parts: string[] = [];
        if (options.instructions?.trim()) parts.push(options.instructions.trim());
        parts.push(CODE_NOTICE);
        if (pairs.length > 0) parts.push(`Notes:\n${pairs.map((text, i) => `[${i + 1}] ${text}`).join("\n")}`);
        parts.push(`Question: ${asked.text}`);
        let composed = parts.join("\n\n");
        const legend = legendOf(composed, await valuesOf(composed, issued));
        if (legend.length > 0) composed += `\n\nPossible links between codes:\n${legend.join("\n")}`;

        // Final check on everything that leaves: patterns and dictionary, a few milliseconds.
        const checked = await twin.protect(composed, { mode: "patterns" });
        if (checked.spans.length > 0) logger.warn(`Final check covered ${checked.spans.length} more values before sending`);
        issue(checked.spans, issued);
        checkedTypes = countTypes(checked.spans);
        prompt = checked.text;
      } catch (error) {
        await failed("protect", error);
        throw await refused(error);
      }
      if (finalCheck === "block" && Object.keys(checkedTypes).length > 0) {
        const error = new FinalCheckError(checkedTypes);
        await failed("check", error, prompt, checkedTypes);
        throw error;
      }

      let answer: string;
      try {
        answer = await provider.complete(prompt);
      } catch (error) {
        await failed("provider", error, prompt);
        throw error;
      }
      try {
        // Recorded only once the AI service accepted it; the record then checks the answer.
        const exit = await exits.sent({ ...receipt(prompt, issued), checked: checkedTypes });
        return { answer: await reveal(answer, exit), prompt, exit };
      } catch (error) {
        throw shut(error);
      }
    },

    async reveal(answer, exit) {
      try {
        return await reveal(answer, exit);
      } catch (error) {
        if (error instanceof VaultIntegrityError) throw shut(error);
        throw error;
      }
    },

    status() {
      return closed
        ? { open: false, reason: closed.reason, since: closed.since, failures: closed.failures, retrying: closed.retrying }
        : twin.ready()
          ? { open: true, failures: 0, retrying: false }
          : { open: false, reason: "the first refresh has not succeeded yet", failures: 0, retrying: true };
    },

    close() {
      clearInterval(timer);
    },
  };
}

function countTypes(spans: readonly MaskedSpan[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const span of spans) counts[span.type] = (counts[span.type] ?? 0) + 1;
  return counts;
}

function typeOf(code: string): string {
  return code.slice(0, code.lastIndexOf("_"));
}

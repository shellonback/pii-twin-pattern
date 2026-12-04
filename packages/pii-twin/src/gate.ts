import type { PiiTwinConfig } from "./config.ts";
import type { CodeStore, Provider } from "./contracts.ts";
import { VaultIntegrityError } from "./crypto.ts";
import { fold } from "./dictionary.ts";
import type { Protected } from "./protected.ts";
import type { Logger, Twin } from "./twin.ts";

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
  provider: Provider;
  config: PiiTwinConfig;
  /** The project's instructions to the AI service; they pass the final check too. */
  instructions?: string;
  logger?: Logger;
  retry?: Partial<GateRetry>;
}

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
  /** What was sent: only codes and labels, safe to keep in an audit log. */
  prompt: Protected;
}

export interface Gate {
  /** Protects the question, adds the notes' pairs, checks everything and sends it; the answer comes back in clear. */
  ask(question: string, options?: { notes?: readonly string[] }): Promise<GateAnswer>;
  status(): GateStatus;
  /** Stops the attempts to reopen. */
  close(): void;
}

/** Nothing leaves while the gate is closed. */
export class GateClosedError extends Error {
  constructor(reason: string, options?: { cause?: unknown }) {
    super(`PII Twin gate is closed: ${reason}`, options);
    this.name = "GateClosedError";
  }
}

const CODE_IN_TEXT = /\[\[([A-Z][A-Z0-9_]*_\d+)\]\]/g;
// Brackets single or double, with spaces, "-", "_" or nothing before the number; or a bare upper-case code.
const CODE_IN_ANSWER = /\[{1,2}\s*([A-Za-z][A-Za-z _-]*?)[\s_-]*(\d+)\s*\]{1,2}|\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*)_(\d+)\b/g;
const CODE_NOTICE = "Values in [[double brackets]] are hidden: write them exactly as given.";

/** The only way out to the external service. */
export function createGate(options: GateOptions): Gate {
  const { twin, codes, provider, config } = options;
  const logger = options.logger ?? console;
  const retry = { ...DEFAULT_RETRY, ...options.retry };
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

  async function valuesOf(text: string): Promise<Map<string, string>> {
    const values = new Map<string, string>();
    for (const [, code] of text.matchAll(CODE_IN_TEXT)) {
      if (values.has(code!)) continue;
      const value = await codes.valueOf(code!);
      if (value !== undefined) values.set(code!, value);
    }
    return values;
  }

  /** Puts back the values of codes sent in this prompt; anything else stays as written. */
  async function reveal(answer: string, sent: Map<string, string>, prompt: string): Promise<string> {
    // A bare code already written in the prompt is plain text (e.g. a user named PERSON_3), not a code.
    const literal = prompt.replace(CODE_IN_TEXT, " ");
    let output = "";
    let position = 0;
    for (const match of answer.matchAll(CODE_IN_ANSWER)) {
      const bare = match[3] !== undefined;
      const type = bare ? match[3]! : match[1]!.trim().toUpperCase().replace(/[\s-]+/gu, "_");
      const code = `${type}_${Number(bare ? match[4] : match[2])}`;
      const value = sent.get(code);
      if (value === undefined || (bare && new RegExp(`\\b${code}\\b`).test(literal))) continue;
      output += answer.slice(position, match.index) + value;
      position = match.index + match[0].length;
    }
    return output + answer.slice(position);
  }

  return {
    async ask(question, { notes = [] } = {}) {
      if (closed) throw new GateClosedError(closed.reason);
      // Not ready yet: one refresh now, so the gate opens at once or closes with the real reason.
      if (!twin.ready()) await twin.refresh().catch((error: unknown) => Promise.reject(shut(error)));
      let prompt: Protected;
      let sent: Map<string, string>;
      try {
        // The question is new text, never seen by the job: it runs the models like a note.
        const asked = await twin.protect(question, { mode: "full", timeout: retry.questionTimeout });
        const pairs = [];
        for (const id of notes) {
          const pair = await twin.pair(id);
          if (pair) pairs.push(pair.text);
        }
        const parts: string[] = [];
        if (options.instructions?.trim()) parts.push(options.instructions.trim());
        parts.push(CODE_NOTICE);
        if (pairs.length > 0) parts.push(`Notes:\n${pairs.map((text, i) => `[${i + 1}] ${text}`).join("\n")}`);
        parts.push(`Question: ${asked.text}`);
        let composed = parts.join("\n\n");
        const legend = legendOf(composed, await valuesOf(composed));
        if (legend.length > 0) composed += `\n\nPossible links between codes:\n${legend.join("\n")}`;

        // Final check on everything that leaves: patterns and dictionary, a few milliseconds.
        const checked = await twin.protect(composed, { mode: "patterns" });
        if (checked.spans.length > 0) logger.warn(`Final check covered ${checked.spans.length} more values before sending`);
        prompt = checked.text;
        sent = await valuesOf(prompt);
      } catch (error) {
        throw shut(error);
      }

      const answer = await provider.complete(prompt);
      try {
        return { answer: await reveal(answer, sent, prompt), prompt };
      } catch (error) {
        throw shut(error);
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

function typeOf(code: string): string {
  return code.slice(0, code.lastIndexOf("_"));
}

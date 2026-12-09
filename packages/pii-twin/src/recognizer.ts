import type { Recognizer } from "./contracts.ts";
import type { Analysis, AnalyzeMode, Finding } from "./types.ts";

/** Longest wait per request, in milliseconds. */
export interface RecognizerTimeouts {
  full: number;
  patterns: number;
  health: number;
}

export interface HttpRecognizerOptions {
  /** Base address of the recognizer service. */
  url: string | URL;
  timeouts?: Partial<RecognizerTimeouts>;
}

// Models on CPU are slow on long notes; patterns alone answer in milliseconds, while a user waits.
export const DEFAULT_TIMEOUTS: RecognizerTimeouts = { full: 60_000, patterns: 5_000, health: 5_000 };

export type RecognizerErrorReason = "unreachable" | "timeout" | "http" | "invalid-response";

/** The recognizer could not give usable findings: nothing must be sent. */
export class RecognizerError extends Error {
  readonly reason: RecognizerErrorReason;
  readonly status: number | undefined;

  constructor(reason: RecognizerErrorReason, message: string, options: { status?: number; cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.name = "RecognizerError";
    this.reason = reason;
    this.status = options.status;
  }
}

const TYPE_PATTERN = /^[A-Z][A-Z0-9_]*$/;

/** Recognizer reached over HTTP: one attempt per call, retries belong to the Gate. */
export function createHttpRecognizer(options: HttpRecognizerOptions): Recognizer {
  const base = new URL(String(options.url));
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const timeouts = { ...DEFAULT_TIMEOUTS, ...options.timeouts };
  for (const [name, value] of Object.entries(timeouts)) {
    if (!(Number.isFinite(value) && value > 0)) throw new RangeError(`Invalid ${name} timeout: ${value}`);
  }

  async function call(path: string, timeout: number, init: RequestInit = {}): Promise<unknown> {
    const signal = AbortSignal.timeout(timeout);
    try {
      const response = await fetch(new URL(path, base), { ...init, signal });
      if (!response.ok) {
        // The body is never read: an error page may echo part of the text.
        await response.body?.cancel();
        throw new RecognizerError("http", `Recognizer answered HTTP ${response.status}`, { status: response.status });
      }
      const body = await response.text();
      try {
        return JSON.parse(body);
      } catch {
        throw new RecognizerError("invalid-response", "Recognizer answer is not JSON");
      }
    } catch (error) {
      if (error instanceof RecognizerError) throw error;
      if (signal.aborted) throw new RecognizerError("timeout", `Recognizer did not answer within ${timeout} ms`);
      throw new RecognizerError("unreachable", `Recognizer unreachable at ${base.origin}`, { cause: error });
    }
  }

  return {
    async analyze(text, { mode = "full", timeout } = {}) {
      if (mode !== "full" && mode !== "patterns") throw new RangeError(`Unknown analyze mode: ${String(mode)}`);
      if (timeout !== undefined && !(Number.isFinite(timeout) && timeout > 0)) throw new RangeError(`Invalid timeout: ${timeout}`);
      const body = await call("analyze", timeout ?? timeouts[mode], {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text, mode }),
      });
      return readAnalysis(body, text);
    },

    async version() {
      const body = await call("health", timeouts.health);
      if (!isRecord(body) || body.status !== "ready") throw invalid("health status is not ready");
      return readVersion(body.version);
    },
  };
}

/** Checks the answer and moves offsets from Unicode characters to JavaScript string positions. */
function readAnalysis(body: unknown, text: string): Analysis {
  if (!isRecord(body) || !Array.isArray(body.findings)) throw invalid("findings are missing");
  const version = readVersion(body.version);
  const recognizers = readRecognizers(body.recognizers);
  const offsets = codePointOffsets(text);
  const last = offsets.length - 1;
  const findings = body.findings.map((item: unknown): Finding => {
    if (!isRecord(item)) throw invalid("a finding is not an object");
    const { start, end, type, score, source } = item;
    if (!Number.isInteger(start) || !Number.isInteger(end)) throw invalid("offsets are not integers");
    const [from, to] = [start as number, end as number];
    if (from < 0 || from >= to || to > last) throw invalid("offsets fall outside the text");
    if (typeof type !== "string" || !TYPE_PATTERN.test(type)) throw invalid("a type has the wrong shape");
    if (typeof score !== "number" || !(score >= 0 && score <= 1)) throw invalid("a score is outside 0..1");
    if (typeof source !== "string" || !/^recognizer:.+/.test(source)) throw invalid("a source is not a recognizer");
    // A source must have declared the type it gives, or agreement could not be told.
    if (!recognizers[source]?.includes(type)) throw invalid("a finding comes from an undeclared source or type");
    return { start: offsets[from]!, end: offsets[to]!, type, score, source: source as Finding["source"] };
  });
  return { version, recognizers, rules: readRules(body.rules, recognizers), findings };
}

/** Older recognizers send no rules: every source then counts as a model. */
function readRules(value: unknown, recognizers: Analysis["recognizers"]): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((source) => typeof source === "string" && source in recognizers)) {
    throw invalid("rules are not declared sources");
  }
  return [...value];
}

function readRecognizers(value: unknown): Analysis["recognizers"] {
  if (!isRecord(value)) throw invalid("recognizers are missing");
  const recognizers: Record<string, string[]> = {};
  for (const [source, types] of Object.entries(value)) {
    if (!/^recognizer:.+/.test(source)) throw invalid("a recognizer name has the wrong shape");
    if (!Array.isArray(types) || !types.every((type) => typeof type === "string" && TYPE_PATTERN.test(type))) {
      throw invalid("recognizer types have the wrong shape");
    }
    recognizers[source] = [...types];
  }
  return recognizers;
}

function readVersion(value: unknown): string {
  if (typeof value !== "string" || value === "") throw invalid("version is missing");
  return value;
}

/** Position in the string of every character offset, end of text included: an emoji counts 1 there and 2 here. */
export function codePointOffsets(text: string): number[] {
  const offsets: number[] = [];
  let position = 0;
  for (const char of text) {
    offsets.push(position);
    position += char.length;
  }
  offsets.push(position);
  return offsets;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(detail: string): RecognizerError {
  return new RecognizerError("invalid-response", `Recognizer answer is not valid: ${detail}`);
}

import { configVersion, type PiiTwinConfig } from "./config.ts";
import type { NameSource, NoteSource, Recognizer } from "./contracts.ts";
import { VaultIntegrityError } from "./crypto.ts";
import { buildDictionary, fold, type Dictionary } from "./dictionary.ts";
import { createProtector, type Protection, type Protector } from "./protect.ts";
import type { AnalyzeMode, KnownName, Note, Pair, PairVersions } from "./types.ts";
import type { Vault } from "./vault.ts";

/** Where the library writes what it does: never values, only ids, counts and reasons. */
export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** Milliseconds between job rounds and refreshes, and notes read at a time. */
export interface Schedule {
  jobEvery: number;
  refreshEvery: number;
  batchSize: number;
  /** Milliseconds between two checks for pairs whose note is gone; the first job round after start always checks. */
  reconcileEvery: number;
}

// Each round empties the queue one note at a time; the batch only limits notes held in memory.
export const DEFAULT_SCHEDULE: Schedule = { jobEvery: 15 * 60_000, refreshEvery: 60 * 60_000, batchSize: 50, reconcileEvery: 24 * 60 * 60_000 };

export interface TwinOptions {
  config: PiiTwinConfig;
  vault: Vault;
  recognizer: Recognizer;
  notes: NoteSource;
  names: NameSource;
  logger?: Logger;
  schedule?: Partial<Schedule>;
}

/** What a job round did. */
export interface JobReport {
  protected: number;
  regenerated: number;
  deleted: number;
  unchanged: number;
  /** Notes skipped because they could not be protected: nothing of them goes out, and the next round tries again. */
  failed: number;
}

export interface Twin {
  /** Refreshes and starts the timers; the first round, for notes changed while stopped, runs in the background: await runJob() to wait for it. */
  start(): Promise<void>;
  /** Stops the timers and waits for the running round. */
  stop(): Promise<void>;
  /** Reads names and allow list again: call it also right after a Block or Unblock. */
  refresh(): Promise<void>;
  /** One job round: new and changed notes, then pairs with old versions, until none is left. */
  runJob(): Promise<JobReport>;
  /** The pair of a note, regenerated first if the note or the versions changed; undefined if the note is gone. */
  pair(id: string): Promise<Pair | undefined>;
  /** Call it when the project deletes a note. */
  noteDeleted(id: string): Promise<void>;
  /** Deletes the pairs whose note no longer exists (regenerated notes, a pulled vault, files removed by hand); returns how many. */
  reconcile(): Promise<number>;
  /** Protects a text with the current settings; names found with full agreement are remembered. */
  protect(text: string, options?: { mode?: AnalyzeMode; timeout?: number }): Promise<Protection>;
  /** True once the first refresh succeeded. */
  ready(): boolean;
  /** Versions new pairs are made with; undefined before the first refresh. */
  versions(): PairVersions | undefined;
}

/** Settings swapped together, so no one sees a new dictionary with an old allow list. */
interface State {
  dictionary: Dictionary;
  protector: Protector;
  config: string;
  types: PiiTwinConfig["types"];
}

/** Keeps pairs and dictionary up to date in the background. */
export function createTwin(options: TwinOptions): Twin {
  const { config, vault, recognizer, notes, names } = options;
  const logger = options.logger ?? console;
  const schedule = { ...DEFAULT_SCHEDULE, ...options.schedule };
  for (const [name, value] of Object.entries(schedule)) {
    if (!(Number.isInteger(value) && value > 0)) throw new RangeError(`Invalid ${name}: ${value}`);
  }

  let state: State | undefined;
  let recognizerVersion: string | undefined;
  let running: Promise<JobReport> | undefined;
  let jobTimer: NodeJS.Timeout | undefined;
  let refreshTimer: NodeJS.Timeout | undefined;
  let started = false;
  // Undefined until the first round: notes deleted while the service was stopped are found at once.
  let reconciledAt: number | undefined;
  // Set by stop(): a round in progress ends after the note it is working on.
  let stopping = false;

  const current = (): State => {
    if (!state) throw new Error("PII Twin is not ready: the first refresh has not succeeded");
    return state;
  };

  const currentVersions = (used: State, recognizer: string): PairVersions => ({ recognizer, config: used.config });

  async function refresh(): Promise<void> {
    const [projectNames, projectAllowList, version] = await Promise.all([names.names(), names.allowList(), recognizer.version()]);
    const allowList = [...new Set([...config.allowList, ...projectAllowList])];
    const effective: PiiTwinConfig = { ...config, allowList };
    const allowed = new Set(allowList.map((word) => fold(word.trim())));

    // Block: a name now in the allow list loses its code and leaves the remembered names.
    let forgotten = 0;
    const remembered: KnownName[] = [];
    for (const name of await vault.remembered.list()) {
      if (allowed.has(fold(name.value.trim()))) {
        await vault.remembered.remove(name);
        if (await vault.codes.forget(name.type, name.value)) forgotten++;
      } else {
        remembered.push(name);
      }
    }
    const codedTypes = Object.entries(effective.types).filter(([, treatment]) => treatment === "code").map(([type]) => type);
    for (const word of allowList) {
      for (const type of codedTypes) if (await vault.codes.forget(type, word)) forgotten++;
    }

    const dictionary = buildDictionary([...projectNames, ...remembered], effective);
    const protector = createProtector({ config: effective, dictionary, recognizer, codes: vault.codes });
    const changed = state?.config !== undefined && state.config !== configVersion(effective);
    state = { dictionary, protector, config: configVersion(effective), types: effective.types };
    recognizerVersion = version;
    logger.info(
      `Refreshed: ${dictionary.size} names, ${allowList.length} allowed words, ${forgotten} codes forgotten` +
        (changed ? ", settings changed: pairs will be regenerated" : ""),
    );
  }

  /** Protects with the state of this moment and remembers the new names. */
  async function protectWith(used: State, text: string, mode: AnalyzeMode, timeout?: number): Promise<Protection> {
    const protection = await used.protector.protect(text, timeout === undefined ? { mode } : { mode, timeout });
    recognizerVersion = protection.version;
    for (const name of protection.remember) {
      await vault.remembered.add(name);
      used.dictionary.add(name);
    }
    return protection;
  }

  /** True if the pair still shows, outside its codes and labels, a name the dictionary learned after it was made. */
  function showsKnownName(used: State, pair: Pair): boolean {
    return used.dictionary.find(pair.text).some(
      (found) => (used.types[found.type] ?? "label") !== "keep" && pair.spans.every((span) => found.end <= span.start || found.start >= span.end),
    );
  }

  /** Makes the pair of a note, unless an up-to-date one already exists. */
  async function pairOf(note: Note): Promise<{ pair: Pair; made: boolean }> {
    const used = current();
    const sourceHash = vault.hashSource(note.text);
    const existing = await vault.pairs.get(note.id);
    if (
      existing && existing.sourceHash === sourceHash && recognizerVersion !== undefined &&
      isCurrent(existing.versions, currentVersions(used, recognizerVersion)) && !showsKnownName(used, existing)
    ) {
      return { pair: existing, made: false };
    }
    const protection = await protectWith(used, note.text, "full");
    const pair: Pair = {
      id: note.id,
      sourceHash,
      text: protection.text,
      spans: protection.spans,
      versions: currentVersions(used, protection.version),
      createdAt: new Date().toISOString(),
    };
    await vault.pairs.save(pair);
    await vault.failed.remove(note.id);
    return { pair, made: true };
  }

  /** One note of the job: true if its pair was made, false if it was current, undefined if the note was skipped. */
  async function attempt(note: Note): Promise<boolean | undefined> {
    try {
      return (await pairOf(note)).made;
    } catch (error) {
      if (error instanceof VaultIntegrityError) throw error;
      // Recognizer down: every note would fail, so the round stops here and the cursor stays.
      try {
        await recognizer.version();
      } catch {
        throw error;
      }
      // Only this note fails (too long, too slow): skipped, so it cannot hold back the ones after it.
      const reason = error instanceof Error ? error.message : String(error);
      await vault.failed.add(note.id, reason);
      logger.error(`Note ${note.id} could not be protected and is skipped: ${reason}`);
      return undefined;
    }
  }

  async function round(): Promise<JobReport> {
    if (!state) await refresh();
    const report: JobReport = { protected: 0, regenerated: 0, deleted: 0, unchanged: 0, failed: 0 };
    // Each note is tried once per round, wherever it comes up.
    const tried = new Set<string>();
    const count = (made: boolean | undefined, as: "protected" | "regenerated"): void => {
      if (made === undefined) report.failed++;
      else if (made) report[as]++;
      else if (as === "protected") report.unchanged++;
    };

    // Notes skipped in earlier rounds.
    for (const id of await vault.failed.list()) {
      if (stopping) break;
      tried.add(id);
      const note = await notes.get(id);
      if (note) {
        count(await attempt(note), "protected");
      } else {
        await vault.failed.remove(id);
        if (await vault.pairs.delete(id)) report.deleted++;
      }
    }

    // New and changed notes: the cursor moves only after the whole batch is saved or skipped.
    for (;;) {
      const cursor = await vault.cursor.get();
      const batch = await notes.changedSince(cursor, schedule.batchSize);
      for (const note of batch.notes) {
        if (tried.has(note.id)) continue;
        tried.add(note.id);
        count(await attempt(note), "protected");
      }
      await vault.cursor.set(batch.cursor);
      if (batch.notes.length < schedule.batchSize || stopping) break;
    }

    // Pairs made with old versions; each id once per round, so a failing one cannot loop.
    const seen = new Set<string>();
    for (;;) {
      const versions = currentVersions(current(), recognizerVersion!);
      const ids = (await vault.pairs.outdated(versions, schedule.batchSize + seen.size)).filter((id) => !seen.has(id));
      if (ids.length === 0 || stopping) break;
      for (const id of ids.slice(0, schedule.batchSize)) {
        seen.add(id);
        const note = await notes.get(id);
        if (!note) {
          // Safety net: a note deleted without noteDeleted() loses its pair here.
          if (await vault.pairs.delete(id)) report.deleted++;
        } else if (!tried.has(id)) {
          count(await attempt(note), "regenerated");
        }
      }
    }

    if (!stopping && (reconciledAt === undefined || Date.now() - reconciledAt >= schedule.reconcileEvery)) {
      report.deleted += await reconcile();
    }
    return report;
  }

  /** Goes through the pairs a batch at a time and deletes those whose note is gone. */
  async function reconcile(): Promise<number> {
    const gone: string[] = [];
    let found = 0;
    let after: string | undefined;
    for (;;) {
      const ids = await vault.pairs.ids(after === undefined ? { limit: schedule.batchSize } : { after, limit: schedule.batchSize });
      if (ids.length === 0) break;
      const alive = notes.existing
        ? new Set(await notes.existing(ids))
        : new Set((await Promise.all(ids.map(async (id) => ((await notes.get(id)) ? id : undefined)))).filter((id) => id !== undefined));
      for (const id of ids) {
        if (alive.has(id)) found++;
        else gone.push(id);
      }
      after = ids.at(-1);
      if (ids.length < schedule.batchSize || stopping) break;
    }
    reconciledAt = Date.now();
    // No note found at all is more likely a wrong query than an emptied project: nothing is deleted.
    if (found === 0 && gone.length > 0) {
      logger.warn(`Reconcile stopped: none of ${gone.length} notes found in the project, check the notes source`);
      return 0;
    }
    let deleted = 0;
    for (const id of gone) {
      await vault.failed.remove(id);
      if (await vault.pairs.delete(id)) deleted++;
    }
    return deleted;
  }

  function runJob(): Promise<JobReport> {
    // One round at a time: a call during a round gets that round.
    running ??= round().finally(() => (running = undefined));
    return running;
  }

  async function logged<T>(what: string, work: () => Promise<T>): Promise<T | undefined> {
    try {
      return await work();
    } catch (error) {
      logger.error(`${what} failed: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  async function jobTick(): Promise<void> {
    const report = await logged("Job round", runJob);
    if (report && report.protected + report.regenerated + report.deleted + report.failed > 0) {
      logger.info(`Job round: ${report.protected} protected, ${report.regenerated} regenerated, ${report.deleted} deleted, ${report.failed} failed`);
    }
    // The next round is planned after this one ends, so rounds never overlap.
    if (started) jobTimer = setTimeout(jobTick, schedule.jobEvery);
  }

  return {
    async start() {
      if (started) return;
      started = true;
      stopping = false;
      await logged("Refresh", refresh);
      refreshTimer = setInterval(() => void logged("Refresh", refresh), schedule.refreshEvery);
      // Not awaited: a large archive must not keep the service from starting.
      void jobTick();
    },

    async stop() {
      started = false;
      stopping = true;
      clearTimeout(jobTimer);
      clearInterval(refreshTimer);
      await running?.catch(() => undefined);
    },

    refresh,
    runJob,

    async pair(id) {
      const note = await notes.get(id);
      if (!note) {
        await vault.pairs.delete(id);
        return undefined;
      }
      return (await pairOf(note)).pair;
    },

    async noteDeleted(id) {
      await vault.failed.remove(id);
      await vault.pairs.delete(id);
    },

    reconcile,

    async protect(text, { mode = "full", timeout } = {}) {
      return protectWith(current(), text, mode, timeout);
    },

    ready: () => state !== undefined,

    versions: () => (state && recognizerVersion !== undefined ? currentVersions(state, recognizerVersion) : undefined),
  };
}

function isCurrent(a: PairVersions, b: PairVersions): boolean {
  return a.recognizer === b.recognizer && a.config === b.config;
}

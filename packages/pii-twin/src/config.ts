import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { CANONICAL_RULES, standardCanonical } from "./canonical.ts";
import type { EntityType, Finding, Treatment } from "./types.ts";

/** Confidence needed to cover a finding, and to give it a code and remember it. */
export interface Thresholds {
  cover: number;
  remember: number;
}

export interface PiiTwinConfig {
  thresholds: Thresholds;
  /** Treatment per type; undeclared types are labelled. "keep" leaves a type in clear, e.g. cities. */
  types: Readonly<Record<EntityType, Treatment>>;
  /** Words never masked, even when found. */
  allowList: readonly string[];
  /** Legal forms dropped from known companies, so "Acme Ltd" is also found as "Acme". */
  legalForms: readonly string[];
  /** Type given to a one-word finding: "Emma" alone is a NAME, "Emma Clarke" a PERSON. */
  singleWordTypes: Readonly<Record<EntityType, EntityType>>;
  /** Fewest words a name needs to be remembered: one word alone is too often a common word. */
  rememberMinWords: number;
  /** Calling code of phone numbers written without one, e.g. "+1". */
  phonePrefix: string;
  /** The project's own form of values, with the version that tells the vault when it changes. */
  canonical?: ProjectCanonical;
}

/** One form for every way of writing a value; `standard` gives the library's form, to extend it. */
export interface ProjectCanonical {
  version: string;
  form(type: EntityType, value: string, standard: (type: EntityType, value: string) => string): string;
}

/** Options of the adopting project: anything left out takes the default. */
export interface PiiTwinOptions {
  thresholds?: Partial<Thresholds>;
  types?: Readonly<Record<EntityType, Treatment>>;
  allowList?: readonly string[];
  /** Replaces the default list: set the forms of the countries you work with. */
  legalForms?: readonly string[];
  /** Replaces the default map. */
  singleWordTypes?: Readonly<Record<EntityType, EntityType>>;
  rememberMinWords?: number;
  /** "+" and 2 to 4 digits; "+1" if left out. */
  phonePrefix?: string;
  canonical?: ProjectCanonical;
}

const TREATMENTS: readonly Treatment[] = ["code", "label", "keep"];

export const DEFAULT_CONFIG: PiiTwinConfig = {
  thresholds: { cover: 0.5, remember: 0.8 },
  types: { PERSON: "code", COMPANY: "code", NAME: "code" },
  allowList: [],
  // Common international forms; dots are optional, so "S.r.l." also matches "Srl".
  singleWordTypes: { PERSON: "NAME" },
  rememberMinWords: 2,
  phonePrefix: "+1",
  legalForms: ["Ltd", "Limited", "LLC", "LLP", "Inc", "Corp", "PLC", "GmbH", "AG", "SA", "SAS", "SARL", "BV", "NV", "S.r.l.", "S.p.A."],
};

/** Merges the project options with the defaults and checks the thresholds. */
export function defineConfig(options: PiiTwinOptions = {}): PiiTwinConfig {
  const thresholds = { ...DEFAULT_CONFIG.thresholds, ...options.thresholds };
  const { cover, remember } = thresholds;
  if (!(cover >= 0 && cover <= remember && remember <= 1)) {
    throw new RangeError(`Invalid thresholds: need 0 <= cover <= remember <= 1, got ${cover} and ${remember}`);
  }
  const rememberMinWords = options.rememberMinWords ?? DEFAULT_CONFIG.rememberMinWords;
  if (!(Number.isInteger(rememberMinWords) && rememberMinWords >= 1)) {
    throw new RangeError(`Invalid rememberMinWords: need an integer >= 1, got ${rememberMinWords}`);
  }
  const phonePrefix = options.phonePrefix ?? DEFAULT_CONFIG.phonePrefix;
  if (!/^\+[1-9]\d{0,3}$/.test(phonePrefix)) throw new RangeError(`Invalid phonePrefix: need "+" and a calling code, got ${phonePrefix}`);
  if (options.canonical && !options.canonical.version.trim()) throw new RangeError("A project canonical form needs a version");
  for (const [type, treatment] of Object.entries(options.types ?? {})) {
    if (!TREATMENTS.includes(treatment)) throw new RangeError(`Invalid treatment for ${type}: ${String(treatment)}`);
  }
  return {
    thresholds,
    types: { ...DEFAULT_CONFIG.types, ...options.types },
    allowList: options.allowList ?? DEFAULT_CONFIG.allowList,
    legalForms: options.legalForms ?? DEFAULT_CONFIG.legalForms,
    singleWordTypes: options.singleWordTypes ?? DEFAULT_CONFIG.singleWordTypes,
    rememberMinWords,
    phonePrefix,
    ...(options.canonical ? { canonical: options.canonical } : {}),
  };
}

/** The form of a value the vault fingerprints: the project's one when set, else the standard. */
export function canonicalOf(config: PiiTwinConfig, type: EntityType, value: string): string {
  const standard = (t: EntityType, v: string) => standardCanonical(t, v, config);
  return config.canonical ? config.canonical.form(type, value, standard) : standard(type, value);
}

/** Everything that shapes a fingerprint: when it changes, the vault computes them again. */
export function identityVersion(config: PiiTwinConfig): string {
  const canonical = JSON.stringify({
    rules: CANONICAL_RULES,
    project: config.canonical?.version ?? null,
    phonePrefix: config.phonePrefix,
    legalForms: [...config.legalForms].sort(),
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 12);
}

/** What to do with a finding: the score decides covering, the agreement of all models decides the code. */
export function treatmentOf(
  finding: Pick<Finding, "type" | "score"> & { agreement?: number },
  config: PiiTwinConfig,
): Treatment | "ignore" {
  if (finding.score < config.thresholds.cover) return "ignore";
  const declared = config.types[finding.type] ?? "label";
  if (declared === "keep") return "keep";
  // A code needs a declared type and high confidence: doubtful values stay out of the vault.
  if (declared === "code" && (finding.agreement ?? finding.score) >= config.thresholds.remember) return "code";
  return "label";
}

/** Release line of the library ("0.2"): a new major or minor rebuilds every pair, a patch does not. */
export function releaseLine(version: string): string {
  const match = /^(\d+)\.(\d+)\.\d+/.exec(version);
  if (!match) throw new Error(`Not a release version: ${version}`);
  return `${match[1]}.${match[2]}`;
}

// The same path from src/ and from dist/.
const PROTECTION_LOGIC = releaseLine(
  (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version,
);

/** Fingerprint of the settings that shape a pair: when it changes, pairs are regenerated. */
export function configVersion(config: PiiTwinConfig): string {
  const canonical = JSON.stringify({
    logic: PROTECTION_LOGIC,
    thresholds: [config.thresholds.cover, config.thresholds.remember],
    types: Object.entries(config.types).sort(([a], [b]) => (a < b ? -1 : 1)),
    allowList: [...config.allowList].sort(),
    legalForms: [...config.legalForms].sort(),
    singleWordTypes: Object.entries(config.singleWordTypes).sort(([a], [b]) => (a < b ? -1 : 1)),
    rememberMinWords: config.rememberMinWords,
    identity: identityVersion(config),
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 12);
}

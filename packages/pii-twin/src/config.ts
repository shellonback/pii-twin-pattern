import { createHash } from "node:crypto";
import type { EntityType, Finding, Treatment } from "./types.ts";

/** Confidence needed to cover a finding, and to give it a code and remember it. */
export interface Thresholds {
  cover: number;
  remember: number;
}

export interface PiiTwinConfig {
  thresholds: Thresholds;
  /** Treatment per type; undeclared types are labelled. */
  types: Readonly<Record<EntityType, Treatment>>;
  /** Words never masked, even when found. */
  allowList: readonly string[];
  /** Legal forms dropped from known companies, so "Acme Ltd" is also found as "Acme". */
  legalForms: readonly string[];
}

/** Options of the adopting project: anything left out takes the default. */
export interface PiiTwinOptions {
  thresholds?: Partial<Thresholds>;
  types?: Readonly<Record<EntityType, Treatment>>;
  allowList?: readonly string[];
  /** Replaces the default list: set the forms of the countries you work with. */
  legalForms?: readonly string[];
}

export const DEFAULT_CONFIG: PiiTwinConfig = {
  thresholds: { cover: 0.5, remember: 0.8 },
  types: { PERSON: "code", COMPANY: "code" },
  allowList: [],
  // Common international forms; dots are optional, so "S.r.l." also matches "Srl".
  legalForms: ["Ltd", "Limited", "LLC", "LLP", "Inc", "Corp", "PLC", "GmbH", "AG", "SA", "SAS", "SARL", "BV", "NV", "S.r.l.", "S.p.A."],
};

/** Merges the project options with the defaults and checks the thresholds. */
export function defineConfig(options: PiiTwinOptions = {}): PiiTwinConfig {
  const thresholds = { ...DEFAULT_CONFIG.thresholds, ...options.thresholds };
  const { cover, remember } = thresholds;
  if (!(cover >= 0 && cover <= remember && remember <= 1)) {
    throw new RangeError(`Invalid thresholds: need 0 <= cover <= remember <= 1, got ${cover} and ${remember}`);
  }
  return {
    thresholds,
    types: { ...DEFAULT_CONFIG.types, ...options.types },
    allowList: options.allowList ?? DEFAULT_CONFIG.allowList,
    legalForms: options.legalForms ?? DEFAULT_CONFIG.legalForms,
  };
}

/** What to do with a finding: ignore it, cover it with a label or replace it with a code. */
export function treatmentOf(finding: Finding, config: PiiTwinConfig): Treatment | "ignore" {
  if (finding.score < config.thresholds.cover) return "ignore";
  // A code needs a declared type and high confidence: doubtful values stay out of the vault.
  if (config.types[finding.type] === "code" && finding.score >= config.thresholds.remember) return "code";
  return "label";
}

/** Fingerprint of the settings that shape a pair: when it changes, pairs are regenerated. */
export function configVersion(config: PiiTwinConfig): string {
  const canonical = JSON.stringify({
    thresholds: [config.thresholds.cover, config.thresholds.remember],
    types: Object.entries(config.types).sort(([a], [b]) => (a < b ? -1 : 1)),
    allowList: [...config.allowList].sort(),
    legalForms: [...config.legalForms].sort(),
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 12);
}

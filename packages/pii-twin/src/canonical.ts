import { fold, stripLegalForm } from "./dictionary.ts";
import type { EntityType } from "./types.ts";

/** Version of the standard rules: when it changes, the vault computes every fingerprint again. */
export const CANONICAL_RULES = 1;

/** Settings the standard rules read. */
export interface CanonicalSettings {
  legalForms: readonly string[];
  /** Calling code given to a phone number written without one, e.g. "+1". */
  phonePrefix: string;
}

/** One form for every way of writing the same value: "+39 347 123 4567" and "0039 3471234567" are one number. */
export function standardCanonical(type: EntityType, value: string, settings: CanonicalSettings): string {
  switch (type) {
    case "EMAIL":
      return general(value.replace(/^\s*mailto:/iu, "")).replace(/\s+/gu, "");
    case "URL":
      return general(value).replace(/^[a-z][a-z0-9+.-]*:\/\//u, "").replace(/^www\./u, "").replace(/\/+$/u, "");
    case "PHONE":
      return phone(value, settings.phonePrefix);
    case "IBAN":
    case "TAX_ID":
    case "CREDIT_CARD":
      return general(value).replace(/[\s.\-/]/gu, "");
    case "COMPANY":
      return general(stripLegalForm(general(value), settings.legalForms));
    default:
      return general(value);
  }
}

/** Any type: no case or accents, no emoji or invisible marks, one kind of apostrophe and dash, no punctuation at the edges. */
function general(value: string): string {
  return fold(value.normalize("NFKC"))
    .replace(/[\p{Extended_Pictographic}\p{So}\p{Sk}\p{Cf}\p{Me}️]/gu, "")
    .replace(/[‘’‛`´]/gu, "'")
    .replace(/[‐-―]/gu, "-")
    .replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, "")
    .replace(/\s+/gu, " ");
}

/**
 * "+" or "00" start an international number; without them the number takes the default calling code.
 * A national leading 0 stays: it is dropped in some countries ("020" → "+44 20") and kept in others ("06" → "+39 06").
 * A project that needs it drops it in `canonical.form` of its configuration.
 */
function phone(value: string, prefix: string): string {
  const text = value.normalize("NFKC");
  const digits = text.replace(/\D/gu, "");
  if (digits === "") return general(text);
  if (/^[\s(]*\+/u.test(text)) return `+${digits}`;
  if (digits.startsWith("00")) return `+${digits.slice(2)}`;
  return `${prefix}${digits}`;
}

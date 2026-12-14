export type { Protected } from "./protected.ts";
export * from "./types.ts";
export type * from "./contracts.ts";
export * from "./config.ts";
export { buildDictionary, fold, stripLegalForm, type Dictionary } from "./dictionary.ts";
export { DEFAULT_EXIT_RETENTION, openVault, rotateVaultKey, type RotateKeyOptions, type Vault, type VaultOptions } from "./vault.ts";
export { createProtector, type Protection, type Protector, type ProtectorOptions } from "./protect.ts";
export { createGate, DEFAULT_RETRY, FinalCheckError, GateClosedError, type FinalCheck, type Gate, type GateAnswer, type GateOptions, type GateRetry, type GateStatus } from "./gate.ts";
export { VaultIntegrityError } from "./crypto.ts";
export { createMockProvider, MOCK_ANSWER, type MockProviderOptions } from "./mock.ts";
export { AdapterError, createSqlAdapter, type SqlAdapter, type SqlAdapterOptions, type SqlQueries, type SqlQuery, type SqlRow } from "./adapter.ts";
export { createTwin, DEFAULT_SCHEDULE, type JobReport, type Logger, type Schedule, type Twin, type TwinOptions } from "./twin.ts";
export {
  createHttpRecognizer,
  DEFAULT_TIMEOUTS,
  RecognizerError,
  type HttpRecognizerOptions,
  type RecognizerErrorReason,
  type RecognizerTimeouts,
} from "./recognizer.ts";

/** Minimum Node version: needed for node:sqlite without flags. */
export const MIN_NODE_VERSION = "22.13.0";

/** True if the given Node version is at least the minimum. */
export function isSupportedNode(version: string = process.versions.node): boolean {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  const [minMajor = 0, minMinor = 0] = MIN_NODE_VERSION.split(".").map(Number);
  return major > minMajor || (major === minMajor && minor >= minMinor);
}

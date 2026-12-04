import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";

/** The two keys of the vault, derived from the project's key. */
export interface VaultKeys {
  encrypt: Buffer;
  fingerprint: Buffer;
}

const IV_LENGTH = 12;
const TAG_LENGTH = 16;

/** Derives one key per job, so encryption and fingerprints never share a key. */
export function deriveKeys(key: Uint8Array): VaultKeys {
  if (key.length !== 32) throw new Error("The vault key must be 32 bytes");
  const derive = (info: string) => Buffer.from(hkdfSync("sha256", key, new Uint8Array(0), info, 32));
  return { encrypt: derive("pii-twin/encrypt"), fingerprint: derive("pii-twin/fingerprint") };
}

/** Keyed hash: the same input gives the same result, and it cannot be computed without the key. */
export function fingerprint(key: Buffer, ...parts: string[]): string {
  return createHmac("sha256", key).update(parts.join("\u0000")).digest("hex");
}

/** AES-256-GCM with a random IV; aad ties the value to its row. */
export function encrypt(key: Buffer, plain: string, aad: string): Buffer {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad));
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

/** A vault value cannot be read: wrong key or changed bytes. Retrying never helps. */
export class VaultIntegrityError extends Error {
  constructor(options?: { cause?: unknown }) {
    super("A vault value cannot be decrypted: wrong key or changed data", options);
    this.name = "VaultIntegrityError";
  }
}

/** Throws VaultIntegrityError if the key is wrong or the bytes were changed. */
export function decrypt(key: Buffer, sealed: Uint8Array, aad: string): string {
  try {
    const data = Buffer.from(sealed);
    const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, IV_LENGTH));
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(data.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH));
    return Buffer.concat([decipher.update(data.subarray(IV_LENGTH + TAG_LENGTH)), decipher.final()]).toString("utf8");
  } catch (error) {
    throw new VaultIntegrityError({ cause: error });
  }
}

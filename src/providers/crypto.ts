import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

const CIPHER_ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const KEY_BYTES = 32;
const HKDF_SALT = Buffer.from('openmotion-provider-credentials', 'utf8');

export class ProviderCryptoError extends Error {
  readonly code: 'provider_encryption_unconfigured' | 'provider_encryption_invalid_key' | 'provider_secret_corrupt';

  constructor(
    code: ProviderCryptoError['code'],
    message: string,
  ) {
    super(message);
    this.name = 'ProviderCryptoError';
    this.code = code;
  }
}

export interface ProviderEncryptionSettings {
  /** Base64-encoded 32-byte AES-256 master key. */
  readonly key?: string;
  /** Current master key version (stored with each ciphertext). */
  readonly keyVersion?: number;
  /** Previous keys for rotation: `<version>:<base64>` entries separated by commas. */
  readonly previousKeys?: string;
}

export function parseEncryptionKey(raw: string | undefined, label = 'PROVIDER_ENCRYPTION_KEY'): Buffer {
  if (!raw || !raw.trim()) {
    throw new ProviderCryptoError(
      'provider_encryption_unconfigured',
      `${label} is not configured; set a base64-encoded 32-byte key before storing provider credentials.`,
    );
  }
  let decoded: Buffer;
  try {
    decoded = Buffer.from(raw.trim(), 'base64');
  } catch {
    throw new ProviderCryptoError('provider_encryption_invalid_key', `${label} must be base64-encoded.`);
  }
  if (decoded.byteLength !== KEY_BYTES) {
    throw new ProviderCryptoError(
      'provider_encryption_invalid_key',
      `${label} must decode to exactly ${KEY_BYTES} bytes (got ${decoded.byteLength}).`,
    );
  }
  return decoded;
}

function parsePreviousKeys(raw: string | undefined): Map<number, Buffer> {
  const keys = new Map<number, Buffer>();
  if (!raw?.trim()) return keys;
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const separator = trimmed.indexOf(':');
    if (separator <= 0) continue;
    const version = Number.parseInt(trimmed.slice(0, separator), 10);
    const value = trimmed.slice(separator + 1).trim();
    if (!Number.isInteger(version) || version <= 0 || !value) continue;
    try {
      keys.set(version, parseEncryptionKey(value, `PROVIDER_ENCRYPTION_PREVIOUS_KEYS[v${version}]`));
    } catch {
      // Ignore malformed historic entries; the active key still works.
    }
  }
  return keys;
}

function deriveProviderKey(master: Buffer, version: number): Buffer {
  const derived = hkdfSync('sha256', master, HKDF_SALT, Buffer.from(`provider-credentials/v${version}`, 'utf8'), KEY_BYTES);
  return Buffer.from(derived);
}

/** Redacts secret values from free-form text before logging or returning errors. */
export function redactProviderSecrets(text: string, secrets: readonly (string | undefined | null)[] = []): string {
  let output = text;
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      output = output.split(secret).join('[REDACTED]');
    }
  }
  // Generic bearer / api-key style values that slipped into an upstream error body.
  output = output.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]');
  output = output.replace(/("?(?:api[_-]?key|authorization|access[_-]?token|secret)\b"?\s*[:=]\s*"?)[^"\s,}]{8,}/gi, '$1[REDACTED]');
  return output;
}

/** Only the tail of a secret is ever returned to clients or stored as hint metadata. */
export function maskProviderSecret(plain: string): string {
  const trimmed = plain.trim();
  if (trimmed.length <= 4) return '****';
  return `...${trimmed.slice(-4)}`;
}

export interface EncryptedProviderSecret {
  readonly ciphertext: string;
  readonly keyVersion: number;
  readonly hint: string;
}

/**
 * AES-256-GCM secret box used for `provider_credentials.secret_ciphertext`.
 *
 * Format: `v<keyVersion>:<iv>:<authTag>:<ciphertext>` (base64url segments).
 * Keys are derived per version via HKDF so rotating `PROVIDER_ENCRYPTION_KEY` with
 * `PROVIDER_ENCRYPTION_KEY_VERSION` keeps old ciphertexts decryptable through
 * `PROVIDER_ENCRYPTION_PREVIOUS_KEYS`.
 */
export class ProviderSecretBox {
  private readonly settings: ProviderEncryptionSettings;

  constructor(settings: ProviderEncryptionSettings) {
    this.settings = settings;
  }

  get configured(): boolean {
    return Boolean(this.settings.key?.trim());
  }

  get currentKeyVersion(): number {
    return this.settings.keyVersion ?? 1;
  }

  encrypt(plaintext: string): EncryptedProviderSecret {
    const secret = plaintext;
    const version = this.currentKeyVersion;
    const master = parseEncryptionKey(this.settings.key);
    const key = deriveProviderKey(master, version);
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(CIPHER_ALGORITHM, key, iv);
    const encrypted = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    const ciphertext = [
      `v${version}`,
      iv.toString('base64url'),
      tag.toString('base64url'),
      encrypted.toString('base64url'),
    ].join(':');
    return { ciphertext, keyVersion: version, hint: maskProviderSecret(secret) };
  }

  decrypt(ciphertext: string, storedVersion?: number): string {
    const parts = ciphertext.split(':');
    if (parts.length !== 4 || !parts[0].startsWith('v')) {
      throw new ProviderCryptoError('provider_secret_corrupt', 'Stored provider credential is malformed.');
    }
    const version = Number.parseInt(parts[0].slice(1), 10);
    const effectiveVersion = Number.isInteger(version) && version > 0 ? version : (storedVersion ?? 1);
    const key = this.keyForVersion(effectiveVersion);
    try {
      const iv = Buffer.from(parts[1], 'base64url');
      const tag = Buffer.from(parts[2], 'base64url');
      const data = Buffer.from(parts[3], 'base64url');
      const decipher = createDecipheriv(CIPHER_ALGORITHM, key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    } catch {
      throw new ProviderCryptoError(
        'provider_secret_corrupt',
        `Stored provider credential could not be decrypted (key version ${effectiveVersion}); check PROVIDER_ENCRYPTION_KEY history.`,
      );
    }
  }

  mask(value: string): string {
    return maskProviderSecret(value);
  }

  private keyForVersion(version: number): Buffer {
    if (version === this.currentKeyVersion) {
      return deriveProviderKey(parseEncryptionKey(this.settings.key), version);
    }
    const previous = parsePreviousKeys(this.settings.previousKeys).get(version);
    if (!previous) {
      throw new ProviderCryptoError(
        'provider_encryption_unconfigured',
        `No encryption key is configured for provider credential key version ${version}.`,
      );
    }
    return deriveProviderKey(previous, version);
  }
}

export function createSecretBoxFromConfig(config: {
  PROVIDER_ENCRYPTION_KEY?: string;
  PROVIDER_ENCRYPTION_KEY_VERSION?: number;
  PROVIDER_ENCRYPTION_PREVIOUS_KEYS?: string;
}): ProviderSecretBox {
  return new ProviderSecretBox({
    key: config.PROVIDER_ENCRYPTION_KEY,
    keyVersion: config.PROVIDER_ENCRYPTION_KEY_VERSION ?? 1,
    previousKeys: config.PROVIDER_ENCRYPTION_PREVIOUS_KEYS,
  });
}

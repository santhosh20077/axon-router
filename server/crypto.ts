import crypto from 'node:crypto';

const ENVELOPE_PREFIX = 'v1';

/**
 * Derives a 32-byte AES-256 key from OMNIROUTE_MASTER_KEY when provided,
 * or falls back to a server-generated vault seed persisted in SQLite vault_meta.
 */
export function deriveAesKey(vaultSeed: string): Buffer {
  const configured = process.env.OMNIROUTE_MASTER_KEY?.trim();
  const material = configured && configured.length > 0 ? configured : vaultSeed;
  return crypto.createHash('sha256').update(material, 'utf8').digest();
}

export function encryptSecret(plaintext: string, aesKey: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENVELOPE_PREFIX}:${iv.toString('base64')}:${encrypted.toString('base64')}:${tag.toString('base64')}`;
}

export function decryptSecret(envelope: string, aesKey: Buffer): string {
  const parts = envelope.split(':');
  if (parts.length !== 4 || parts[0] !== ENVELOPE_PREFIX) {
    throw new Error('Invalid encrypted key envelope format');
  }
  const iv = Buffer.from(parts[1], 'base64');
  const ciphertext = Buffer.from(parts[2], 'base64');
  const tag = Buffer.from(parts[3], 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}

export function maskApiKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (trimmed.length <= 8) {
    return `••••${trimmed.slice(-2)}`;
  }
  const prefix = trimmed.slice(0, 4);
  const suffix = trimmed.slice(-4);
  return `${prefix}••••${suffix}`;
}

export function generateGatewayToken(): { rawToken: string; prefix: string; salt: string; hash: string } {
  const randomPart = crypto.randomBytes(24).toString('base64url');
  const rawToken = `orl_${randomPart}`;
  const prefix = rawToken.slice(0, 10);
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(rawToken, salt, 32).toString('hex');
  return { rawToken, prefix, salt, hash };
}

export function verifyGatewayToken(rawToken: string, salt: string, expectedHash: string): boolean {
  const actual = crypto.scryptSync(rawToken, salt, 32);
  const expected = Buffer.from(expectedHash, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export function hashPromptCacheKey(input: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

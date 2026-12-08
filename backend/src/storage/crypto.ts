import crypto from 'crypto';
import { env } from '../config/env';

const ALGORITHM = 'aes-256-gcm';
const KEY_VERSION = 'v1';

function deriveKey(secret: string): Buffer {
  // Always derive an exact 32-byte key from the configured ENCRYPTION_KEY
  return crypto.createHash('sha256').update(secret, 'utf8').digest();
}

export function encryptSecret(plaintext: string, secret = env.encryptionKey): string {
  const key = deriveKey(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${KEY_VERSION}:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptSecret(payload: string, secret = env.encryptionKey): string {
  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== KEY_VERSION) {
    throw new Error('Invalid encrypted secret payload format');
  }
  const [, ivHex, authTagHex, cipherHex] = parts;
  const key = deriveKey(secret);
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  const encrypted = Buffer.from(cipherHex, 'hex');
  if (iv.length !== 12 || authTag.length !== 16) {
    throw new Error('Invalid encrypted secret payload format');
  }
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return decrypted.toString('utf8');
}

export function maskApiKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) {
    return `${trimmed.slice(0, 2)}...${trimmed.slice(-2)}`;
  }
  const prefixLen = Math.min(6, Math.max(3, trimmed.indexOf('-') > 0 ? trimmed.indexOf('-') + 2 : 4));
  return `${trimmed.slice(0, prefixLen)}...${trimmed.slice(-4)}`;
}

/**
 * Compute salted SHA-256 hex digest using configured encryptionKey pepper.
 */
export function hashTokenWithPepper(rawToken: string, pepper = env.encryptionKey): string {
  return crypto.createHash('sha256').update(`${pepper}:${rawToken}`, 'utf8').digest('hex');
}

/**
 * Constant-time token verification using SHA-256 digests and crypto.timingSafeEqual.
 * Supports comparing plaintext candidate against either plaintext legacy keys or stored SHA-256 digests.
 */
export function constantTimeVerifyToken(
  candidate: string,
  expectedDigestOrRaw: string,
  options?: { isHashed?: boolean; pepper?: string },
): boolean {
  if (!candidate || !expectedDigestOrRaw) return false;
  const pepper = options?.pepper ?? env.encryptionKey;

  if (options?.isHashed) {
    const candidateDigest = hashTokenWithPepper(candidate, pepper);
    const a = Buffer.from(candidateDigest, 'hex');
    const b = Buffer.from(expectedDigestOrRaw, 'hex');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  // Hash both plaintext strings to fixed 32-byte digests before timingSafeEqual so lengths never leak
  const a = crypto.createHash('sha256').update(candidate, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expectedDigestOrRaw, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * Generate a scoped gateway token cleanly with one-time raw secret, salted hash, and safe preview.
 */
export function generateScopedAgentToken(pepper = env.encryptionKey): {
  id: string;
  rawToken: string;
  tokenHash: string;
  maskedPreview: string;
} {
  const id = `rk_${crypto.randomBytes(6).toString('hex')}`;
  const rawToken = `reap_${crypto.randomBytes(24).toString('base64url')}`;
  return {
    id,
    rawToken,
    tokenHash: hashTokenWithPepper(rawToken, pepper),
    maskedPreview: maskApiKey(rawToken),
  };
}

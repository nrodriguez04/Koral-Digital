import 'server-only';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { appSecret, isAppSecretConfigured } from './env';
import { log } from './logger';

export const sha256 = (input: string) => createHash('sha256').update(input).digest('hex');

export const hmac = (input: string) => createHmac('sha256', appSecret()).update(input).digest('hex');

export function randomToken(bytes = 32) {
  return randomBytes(bytes).toString('base64url');
}

export function safeEqual(a: string, b: string) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/**
 * Salted, non-reversible fingerprint of an IP for rate limiting. Rotates daily. Null when
 * APP_SECRET is missing: an unsalted hash could be reversed, and a missing setting must not cost
 * the request that asked, so callers fall back to a limit shared by everyone.
 */
export function ipFingerprint(ip: string): string | null {
  if (!isAppSecretConfigured()) {
    log.error('config.app_secret_missing');
    return null;
  }
  const day = new Date().toISOString().slice(0, 10);
  return hmac(`ip:${day}:${ip}`).slice(0, 32);
}

/**
 * Encrypts a stored credential (AES-256-GCM, key derived from APP_SECRET), so a database leak
 * alone does not hand over the mailbox. Changing APP_SECRET makes old values unreadable: the
 * owner reconnects.
 */
export function sealSecret(plain: string): string {
  const key = createHmac('sha256', appSecret()).update('koral:secret-box:v1').digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', iv, cipher.getAuthTag(), data]
    .map((p) => (typeof p === 'string' ? p : p.toString('base64url')))
    .join('.');
}

/** The value sealSecret stored, or null if it was sealed with another APP_SECRET or altered. */
export function openSecret(sealed: string): string | null {
  const [version, iv, tag, data] = sealed.split('.');
  if (version !== 'v1' || !iv || !tag || !data) return null;
  try {
    const key = createHmac('sha256', appSecret()).update('koral:secret-box:v1').digest();
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString(
      'utf8',
    );
  } catch {
    return null;
  }
}

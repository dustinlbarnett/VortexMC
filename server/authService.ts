import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(crypto.scrypt);

const SESSION_SECRET: Buffer = process.env.SESSION_SECRET
  ? crypto.createHash('sha256').update(process.env.SESSION_SECRET).digest()
  : crypto.randomBytes(32);

export const SESSION_COOKIE_NAME = 'vm_session';
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1000;
const USERNAME_RE = /^[a-zA-Z0-9._-]{3,32}$/;

export function validateUsername(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('Username must be a string');
  }
  const trimmed = raw.trim();
  if (!USERNAME_RE.test(trimmed)) {
    throw new Error('Username must be 3–32 characters using letters, numbers, ".", "_", or "-"');
  }
  return trimmed;
}

export function validatePassword(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('Password must be a string');
  }
  if (raw.length < 8 || raw.length > 128) {
    throw new Error('Password must be between 8 and 128 characters');
  }
  return raw;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = (await scryptAsync(password, salt, 64)) as Buffer;
  return `${salt}:${derived.toString('hex')}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  if (!salt || !keyHex) return false;

  const keyBuf = Buffer.from(keyHex, 'hex');
  if (keyBuf.length === 0) return false;

  const derived = (await scryptAsync(password, salt, keyBuf.length)) as Buffer;
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

interface SessionPayload {
  u: string;
  iat: number;
  exp: number;
  jti: string;
}

export function issueSessionToken(username: string): string {
  const now = Date.now();
  const payload: SessionPayload = {
    u: username,
    iat: now,
    exp: now + SESSION_TTL_MS,
    jti: crypto.randomUUID(),
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(encodedPayload)
    .digest('base64url');
  return `${encodedPayload}.${signature}`;
}

export function verifySessionToken(token: string): { username: string; exp: number } | null {
  if (!token || typeof token !== 'string') return null;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0 || dotIdx === token.length - 1) return null;

  const encodedPayload = token.slice(0, dotIdx);
  const providedSig = token.slice(dotIdx + 1);
  if (!encodedPayload || !providedSig) return null;

  const expectedSig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(encodedPayload)
    .digest('base64url');

  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (providedBuf.length !== expectedBuf.length) return null;
  if (!crypto.timingSafeEqual(providedBuf, expectedBuf)) return null;

  try {
    const parsed = JSON.parse(
      Buffer.from(encodedPayload, 'base64url').toString('utf8')
    ) as Partial<SessionPayload>;
    if (
      typeof parsed.u !== 'string' ||
      !parsed.u ||
      typeof parsed.exp !== 'number' ||
      parsed.exp <= Date.now()
    ) {
      return null;
    }
    return { username: parsed.u, exp: parsed.exp };
  } catch {
    return null;
  }
}

export function extractBearerToken(authorizationHeader?: string): string | null {
  if (!authorizationHeader || typeof authorizationHeader !== 'string') return null;
  const match = authorizationHeader.match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
}

export function extractCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader || typeof cookieHeader !== 'string') return null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key !== name) continue;
    const rawVal = part.slice(eqIdx + 1).trim();
    if (!rawVal) return null;
    try {
      return decodeURIComponent(rawVal);
    } catch {
      return rawVal;
    }
  }
  return null;
}

const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 12;
const loginAttempts = new Map<string, number[]>();

export function checkLoginRateLimit(clientKey: string): boolean {
  const now = Date.now();
  const cutoff = now - LOGIN_WINDOW_MS;
  const existing = (loginAttempts.get(clientKey) || []).filter((ts) => ts > cutoff);
  if (existing.length >= MAX_LOGIN_ATTEMPTS) {
    loginAttempts.set(clientKey, existing);
    return false;
  }
  existing.push(now);
  loginAttempts.set(clientKey, existing);

  if (loginAttempts.size > 500) {
    for (const [k, list] of loginAttempts) {
      if (list.every((ts) => ts <= cutoff)) {
        loginAttempts.delete(k);
      }
    }
  }
  return true;
}

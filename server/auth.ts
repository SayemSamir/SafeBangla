import crypto from 'node:crypto';
import type { UserRole } from '../src/types/index.ts';

export interface AuthSessionUser {
  id: string;
  name: string;
  email: string;
  role: UserRole;
}

interface StoredSession {
  sid: string;
  user: AuthSessionUser;
  expiresAt: number;
}

const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const MAX_ACTIVE_SESSIONS = 2000;

const envSessionSecret = (process.env.RESQ_SESSION_SECRET || '').trim();
const SESSION_SIGNING_KEY: Buffer =
  envSessionSecret.length >= 32
    ? crypto.createHash('sha256').update(envSessionSecret).digest()
    : crypto.randomBytes(32);

const activeSessions = new Map<string, StoredSession>();

export function validatePasswordStrength(password: unknown): {
  valid: boolean;
  error?: string;
} {
  if (typeof password !== 'string') {
    return { valid: false, error: 'Password must be a string.' };
  }
  if (password.length < 10) {
    return { valid: false, error: 'Password must be at least 10 characters long.' };
  }
  if (password.length > 128) {
    return { valid: false, error: 'Password must not exceed 128 characters.' };
  }
  if (!/[A-Za-z]/.test(password) || !/[\d!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?`~]/.test(password)) {
    return {
      valid: false,
      error: 'Password must include letters and at least one number or symbol.'
    };
  }
  return { valid: true };
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
  return `scrypt$${salt}$${derivedKey.toString('hex')}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  if (typeof password !== 'string' || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hashHex] = parts;
  if (!salt || !/^[0-9a-f]{128}$/i.test(hashHex)) return false;

  try {
    const expected = Buffer.from(hashHex, 'hex');
    const derived = await new Promise<Buffer>((resolve, reject) => {
      crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) => {
        if (err) reject(err);
        else resolve(key);
      });
    });
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function isEnvAdminPasscodeConfigured(): boolean {
  return Boolean((process.env.RESQ_ADMIN_PASSCODE || '').trim());
}

export function verifyEnvAdminPasscode(candidate: unknown): boolean {
  const configured = (process.env.RESQ_ADMIN_PASSCODE || '').trim();
  if (!configured || typeof candidate !== 'string' || !candidate.trim()) {
    return false;
  }
  const digestExpected = crypto.createHash('sha256').update(configured).digest();
  const digestCandidate = crypto.createHash('sha256').update(candidate.trim()).digest();
  return crypto.timingSafeEqual(digestExpected, digestCandidate);
}

function pruneExpiredSessions(now = Date.now()) {
  for (const [sid, session] of activeSessions.entries()) {
    if (session.expiresAt <= now) {
      activeSessions.delete(sid);
    }
  }
  while (activeSessions.size >= MAX_ACTIVE_SESSIONS) {
    const oldestKey = activeSessions.keys().next().value;
    if (oldestKey !== undefined) activeSessions.delete(oldestKey);
    else break;
  }
}

export function issueSessionToken(user: AuthSessionUser): {
  token: string;
  expiresAt: string;
} {
  const now = Date.now();
  pruneExpiredSessions(now);

  const sid = crypto.randomUUID();
  const expiresAt = now + SESSION_TTL_MS;
  activeSessions.set(sid, {
    sid,
    user: { ...user },
    expiresAt
  });

  const payload = Buffer.from(
    JSON.stringify({
      sid,
      uid: user.id,
      role: user.role,
      exp: expiresAt
    }),
    'utf-8'
  ).toString('base64url');

  const signature = crypto
    .createHmac('sha256', SESSION_SIGNING_KEY)
    .update(payload)
    .digest('base64url');

  return {
    token: `${payload}.${signature}`,
    expiresAt: new Date(expiresAt).toISOString()
  };
}

export function verifySessionToken(authorizationHeader: unknown): AuthSessionUser | null {
  if (typeof authorizationHeader !== 'string') return null;
  const match = /^Bearer\s+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(authorizationHeader.trim());
  if (!match) return null;

  const [payloadPart, signaturePart] = match[1].split('.', 2);
  if (!payloadPart || !signaturePart) return null;

  const expectedSig = crypto
    .createHmac('sha256', SESSION_SIGNING_KEY)
    .update(payloadPart)
    .digest();

  let providedSig: Buffer;
  try {
    providedSig = Buffer.from(signaturePart, 'base64url');
  } catch {
    return null;
  }

  if (providedSig.length !== expectedSig.length) return null;
  if (!crypto.timingSafeEqual(providedSig, expectedSig)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf-8')) as {
      sid?: string;
      uid?: string;
      exp?: number;
    };
    if (!parsed.sid || !parsed.uid || typeof parsed.exp !== 'number') return null;
    if (parsed.exp <= Date.now()) {
      activeSessions.delete(parsed.sid);
      return null;
    }

    const session = activeSessions.get(parsed.sid);
    if (!session || session.user.id !== parsed.uid || session.expiresAt <= Date.now()) {
      return null;
    }
    return { ...session.user };
  } catch {
    return null;
  }
}

export function revokeSessionToken(authorizationHeader: unknown): void {
  if (typeof authorizationHeader !== 'string') return;
  const match = /^Bearer\s+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(authorizationHeader.trim());
  if (!match) return;
  const [payloadPart] = match[1].split('.', 2);
  try {
    const parsed = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf-8')) as {
      sid?: string;
    };
    if (parsed.sid) {
      activeSessions.delete(parsed.sid);
    }
  } catch {
    // Ignore invalid token
  }
}

export function revokeUserSessions(userId: string): void {
  for (const [sid, session] of activeSessions.entries()) {
    if (session.user.id === userId) {
      activeSessions.delete(sid);
    }
  }
}

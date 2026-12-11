import crypto from 'node:crypto';
import type { DbClient } from './db.ts';
import type { UserProfile } from '../shared/schemas.ts';

const EPHEMERAL_FALLBACK_SECRET = crypto.randomBytes(32).toString('hex');

export const REFRESH_COOKIE_NAME = 'ledgerops_refresh';

export function isPersistentSessionSecretConfigured(): boolean {
  const configured = process.env.SESSION_SECRET?.trim();
  return Boolean(configured && configured.length >= 16);
}

function getSessionSecret(): string {
  const configured = process.env.SESSION_SECRET?.trim();
  return configured && configured.length >= 16 ? configured : EPHEMERAL_FALLBACK_SECRET;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const actualBuf = crypto.scryptSync(password, salt, 64);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

export function verifyEnvAdminPasscode(inputPasscode: string): boolean {
  const configured = process.env.ADMIN_PASSCODE?.trim();
  if (!configured) return false;
  const a = Buffer.from(inputPasscode, 'utf8');
  const b = Buffer.from(configured, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function isEnvAdminPasscodeConfigured(): boolean {
  return Boolean(process.env.ADMIN_PASSCODE && process.env.ADMIN_PASSCODE.trim().length > 0);
}

interface TokenPayload {
  sub: number;
  ws: number;
  wsName?: string;
  name: string;
  email: string;
  role: 'admin' | 'staff';
  type?: 'access' | 'refresh';
  exp: number;
}

function signTypedToken(
  user: UserProfile,
  type: 'access' | 'refresh',
  ttlSeconds: number,
): string {
  const payload: TokenPayload = {
    sub: user.id,
    ws: user.workspaceId,
    wsName: user.workspaceName,
    name: user.name,
    email: user.email,
    role: user.role,
    type,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(encodedPayload)
    .digest('base64url');
  return `${encodedPayload}.${sig}`;
}

function verifyTypedToken(
  token: string,
  expectedType: 'access' | 'refresh',
): UserProfile | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encodedPayload, providedSig] = parts;
  if (!encodedPayload || !providedSig) return null;

  const expectedSig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(encodedPayload)
    .digest('base64url');

  const sigBufA = Buffer.from(providedSig, 'utf8');
  const sigBufB = Buffer.from(expectedSig, 'utf8');
  if (sigBufA.length !== sigBufB.length || !crypto.timingSafeEqual(sigBufA, sigBufB)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encodedPayload, 'base64url').toString('utf8'),
    ) as TokenPayload;
    if (
      !parsed ||
      typeof parsed.sub !== 'number' ||
      typeof parsed.ws !== 'number' ||
      !Number.isInteger(parsed.ws) ||
      parsed.ws <= 0 ||
      typeof parsed.exp !== 'number'
    ) {
      return null;
    }
    const tokenType = parsed.type ?? 'access';
    if (tokenType !== expectedType) {
      return null;
    }
    if (parsed.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return {
      id: parsed.sub,
      workspaceId: parsed.ws,
      workspaceName: typeof parsed.wsName === 'string' ? parsed.wsName : undefined,
      name: parsed.name,
      email: parsed.email,
      role: parsed.role,
    };
  } catch {
    return null;
  }
}

export function signAuthToken(user: UserProfile, ttlSeconds = 60 * 60 * 2): string {
  return signTypedToken(user, 'access', ttlSeconds);
}

export function verifyAuthToken(token: string): UserProfile | null {
  return verifyTypedToken(token, 'access');
}

export function signRefreshToken(user: UserProfile, ttlSeconds = 60 * 60 * 24 * 7): string {
  return signTypedToken(user, 'refresh', ttlSeconds);
}

export function verifyRefreshToken(token: string): UserProfile | null {
  return verifyTypedToken(token, 'refresh');
}

export function parseCookies(cookieHeader?: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const segment of cookieHeader.split(';')) {
    const eqIndex = segment.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = segment.slice(0, eqIndex).trim();
    const val = segment.slice(eqIndex + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

export async function getAuthStatus(
  db: DbClient,
): Promise<{ needsBootstrap: boolean; envPasscodeConfigured: boolean }> {
  const row = await db.queryOne<{ count: number | string }>('SELECT COUNT(*) as count FROM users');
  const envConfigured = isEnvAdminPasscodeConfigured();
  return {
    needsBootstrap: Number(row?.count ?? 0) === 0 && !envConfigured,
    envPasscodeConfigured: envConfigured,
  };
}

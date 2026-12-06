import 'dotenv/config';
import express from 'express';
import type { Express, Request, Response, NextFunction } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { createClient } from '@supabase/supabase-js';
import { createRouteHandler, createUploadthing, UTFiles } from 'uploadthing/express';
import { UTApi, UTFile, UploadThingError } from 'uploadthing/server';

const PORT = Number(process.env.PORT || 3000);
const IS_VERCEL = Boolean(process.env.VERCEL);
const CHUNK_SIZE_BYTES = IS_VERCEL ? Math.floor(3.5 * 1024 * 1024) : 8 * 1024 * 1024;
const MAX_CHUNK_PAYLOAD_BYTES = IS_VERCEL ? 4.4 * 1024 * 1024 : 16 * 1024 * 1024;
const SESSION_COOKIE_NAME = 'av_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

function stripQuotesAndSpace(val: string): string {
  return val.trim().replace(/^['"]+|['"]+$/g, '').trim();
}

type ValidUploadThingFileSize =
  | '1MB'
  | '2MB'
  | '4MB'
  | '8MB'
  | '16MB'
  | '32MB'
  | '64MB'
  | '128MB'
  | '256MB'
  | '512MB'
  | '1024MB'
  | '1GB'
  | '2GB'
  | '4GB'
  | '8GB'
  | '16GB'
  | '32GB'
  | '64GB';

const UPLOADTHING_SIZE_TIERS: Array<{
  size: ValidUploadThingFileSize;
  bytes: number;
  label: string;
}> = [
  { size: '1MB', bytes: 1 * 1024 * 1024, label: '1 MB' },
  { size: '2MB', bytes: 2 * 1024 * 1024, label: '2 MB' },
  { size: '4MB', bytes: 4 * 1024 * 1024, label: '4 MB' },
  { size: '8MB', bytes: 8 * 1024 * 1024, label: '8 MB' },
  { size: '16MB', bytes: 16 * 1024 * 1024, label: '16 MB' },
  { size: '32MB', bytes: 32 * 1024 * 1024, label: '32 MB' },
  { size: '64MB', bytes: 64 * 1024 * 1024, label: '64 MB' },
  { size: '128MB', bytes: 128 * 1024 * 1024, label: '128 MB' },
  { size: '256MB', bytes: 256 * 1024 * 1024, label: '256 MB' },
  { size: '512MB', bytes: 512 * 1024 * 1024, label: '512 MB' },
  { size: '1GB', bytes: 1 * 1024 * 1024 * 1024, label: '1 GB' },
  { size: '2GB', bytes: 2 * 1024 * 1024 * 1024, label: '2 GB' },
  { size: '4GB', bytes: 4 * 1024 * 1024 * 1024, label: '4 GB' },
  { size: '8GB', bytes: 8 * 1024 * 1024 * 1024, label: '8 GB' },
  { size: '16GB', bytes: 16 * 1024 * 1024 * 1024, label: '16 GB' },
  { size: '32GB', bytes: 32 * 1024 * 1024 * 1024, label: '32 GB' },
  { size: '64GB', bytes: 64 * 1024 * 1024 * 1024, label: '64 GB' },
];

function parseRequestedUploadThingSize(raw: string): {
  size: ValidUploadThingFileSize;
  bytes: number;
  label: string;
} {
  const cleaned = stripQuotesAndSpace(raw).toUpperCase().replace(/\s+/g, '');
  const defaultTier = UPLOADTHING_SIZE_TIERS.find((t) => t.size === '2GB')!;
  if (!cleaned) return defaultTier;

  const exact = UPLOADTHING_SIZE_TIERS.find((t) => t.size === cleaned);
  if (exact) return exact;

  const match = cleaned.match(/^(\d+(?:\.\d+)?)(MB|GB)$/);
  if (!match) return defaultTier;

  const num = Number(match[1]);
  if (!Number.isFinite(num) || num <= 0) return defaultTier;

  const multiplier = match[2] === 'GB' ? 1024 * 1024 * 1024 : 1024 * 1024;
  const requestedBytes = Math.floor(num * multiplier);

  let chosen = UPLOADTHING_SIZE_TIERS[0];
  for (const tier of UPLOADTHING_SIZE_TIERS) {
    if (tier.bytes <= requestedBytes) {
      chosen = tier;
    }
  }
  return chosen;
}

export function normalizeAndValidateUploadThingToken(
  rawValue: string,
  extraEnv?: {
    secret?: string;
    appId?: string;
    region?: string;
  }
): {
  token: string;
  configured: boolean;
  appId: string;
  error: string;
} {
  const stripOuterWrappers = (val: string) =>
    val.trim().replace(/^[`'"\s]+|[`'"\s]+$/g, '').trim();

  let rawTokenInput = String(rawValue || '').trim();
  let secretCandidate = stripOuterWrappers(String(extraEnv?.secret || ''));
  let appIdCandidate = stripOuterWrappers(String(extraEnv?.appId || ''));
  const rawRegions = stripOuterWrappers(String(extraEnv?.region || ''));
  const regionsList = rawRegions
    ? rawRegions
        .split(',')
        .map((r) => stripOuterWrappers(r))
        .filter(Boolean)
    : ['sea1'];

  // If user pasted multiple KEY='VALUE' lines into one Vercel/Secrets box, extract each key cleanly
  if (rawTokenInput.includes('\n') || /\bUPLOADTHING_(?:SECRET|APP_ID)\s*=/i.test(rawTokenInput)) {
    const tokenLineMatch = rawTokenInput.match(/(?:^|\n)\s*UPLOADTHING_TOKEN\s*=\s*([^\n]+)/i);
    const secretLineMatch = rawTokenInput.match(
      /(?:^|\n)\s*(?:UPLOADTHING_SECRET|UPLOADTHING_API_KEY)\s*=\s*([^\n]+)/i
    );
    const appIdLineMatch = rawTokenInput.match(/(?:^|\n)\s*UPLOADTHING_APP_ID\s*=\s*([^\n]+)/i);
    if (secretLineMatch && !secretCandidate) {
      secretCandidate = stripOuterWrappers(secretLineMatch[1]);
    }
    if (appIdLineMatch && !appIdCandidate) {
      appIdCandidate = stripOuterWrappers(appIdLineMatch[1]);
    }
    if (tokenLineMatch) {
      rawTokenInput = tokenLineMatch[1].trim();
    } else if (secretCandidate && appIdCandidate) {
      rawTokenInput = '';
    }
  }

  let cleaned = stripOuterWrappers(rawTokenInput);
  cleaned = cleaned.replace(/^UPLOADTHING_TOKEN\s*=\s*/i, '');
  cleaned = stripOuterWrappers(cleaned);
  cleaned = cleaned.replace(/^Bearer\s+/i, '');
  cleaned = stripOuterWrappers(cleaned);

  // If no v7 token was given (or it's a sk_ secret) and UPLOADTHING_SECRET + UPLOADTHING_APP_ID exist, synthesize the v7 JSON token
  if ((!cleaned || /^sk_/i.test(cleaned)) && secretCandidate) {
    const resolvedSecret = /^sk_/i.test(cleaned) ? cleaned : secretCandidate;
    if (resolvedSecret.startsWith('sk_') && appIdCandidate) {
      const builtPayload = {
        apiKey: resolvedSecret,
        appId: appIdCandidate,
        regions: regionsList.length > 0 ? regionsList : ['sea1'],
      };
      const builtBase64 = Buffer.from(JSON.stringify(builtPayload), 'utf8').toString('base64');
      return {
        token: builtBase64,
        configured: true,
        appId: appIdCandidate,
        error: '',
      };
    }
    if (!appIdCandidate) {
      return {
        token: '',
        configured: false,
        appId: '',
        error:
          'UPLOADTHING_SECRET is set, so please also add UPLOADTHING_APP_ID (or set UPLOADTHING_TOKEN directly from UploadThing Dashboard -> API Keys).',
      };
    }
  }

  if (!cleaned && secretCandidate && appIdCandidate && secretCandidate.startsWith('sk_')) {
    const builtBase64 = Buffer.from(
      JSON.stringify({
        apiKey: secretCandidate,
        appId: appIdCandidate,
        regions: regionsList.length > 0 ? regionsList : ['sea1'],
      }),
      'utf8'
    ).toString('base64');
    return {
      token: builtBase64,
      configured: true,
      appId: appIdCandidate,
      error: '',
    };
  }

  if (!cleaned) {
    return { token: '', configured: false, appId: '', error: '' };
  }

  const validateParsedPayload = (
    parsed: unknown,
    canonicalBase64: string
  ): {
    token: string;
    configured: boolean;
    appId: string;
    error: string;
  } => {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        token: '',
        configured: false,
        appId: '',
        error:
          'Invalid UPLOADTHING_TOKEN format. Open UploadThing Dashboard -> API Keys, copy the v7 Token (base64 encoded JSON starting with eyJ...), and paste it without quotes.',
      };
    }

    const record = parsed as Record<string, unknown>;
    const apiKey = typeof record.apiKey === 'string' ? record.apiKey.trim() : '';
    const appId = typeof record.appId === 'string' ? record.appId.trim() : '';
    const regions = Array.isArray(record.regions)
      ? record.regions.filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
      : [];

    if (!apiKey.startsWith('sk_')) {
      return {
        token: '',
        configured: false,
        appId: '',
        error:
          'Invalid UPLOADTHING_TOKEN: missing a valid apiKey. Copy the full v7 token from UploadThing Dashboard -> API Keys.',
      };
    }

    if (!appId) {
      return {
        token: '',
        configured: false,
        appId: '',
        error:
          'Invalid UPLOADTHING_TOKEN: missing appId. Copy the full v7 token from UploadThing Dashboard -> API Keys.',
      };
    }

    if (regions.length === 0) {
      return {
        token: '',
        configured: false,
        appId: '',
        error:
          'Invalid UPLOADTHING_TOKEN: missing regions array. Copy the full v7 token from UploadThing Dashboard -> API Keys.',
      };
    }

    return {
      token: canonicalBase64,
      configured: true,
      appId,
      error: '',
    };
  };

  // Support raw JSON pasted directly into the environment variable
  if (cleaned.startsWith('{')) {
    try {
      const parsed = JSON.parse(cleaned);
      const canonical = Buffer.from(cleaned, 'utf8').toString('base64');
      return validateParsedPayload(parsed, canonical);
    } catch {
      return {
        token: '',
        configured: false,
        appId: '',
        error:
          'Invalid UPLOADTHING_TOKEN JSON. Copy the full v7 token from UploadThing Dashboard -> API Keys.',
      };
    }
  }

  // Catch legacy v6 sk_live_ / sk_test_ API keys when UPLOADTHING_APP_ID is absent
  if (/^sk_/i.test(cleaned)) {
    if (appIdCandidate) {
      const builtBase64 = Buffer.from(
        JSON.stringify({
          apiKey: cleaned,
          appId: appIdCandidate,
          regions: regionsList.length > 0 ? regionsList : ['sea1'],
        }),
        'utf8'
      ).toString('base64');
      return {
        token: builtBase64,
        configured: true,
        appId: appIdCandidate,
        error: '',
      };
    }
    return {
      token: '',
      configured: false,
      appId: '',
      error:
        "UPLOADTHING_TOKEN starts with 'sk_...' (legacy v6 secret key). Either also add UPLOADTHING_APP_ID, or replace UPLOADTHING_TOKEN with the v7 Token (starts with 'eyJ...') from Dashboard -> API Keys.",
    };
  }

  // Normalize URL-safe base64, strip internal line breaks/spaces, and restore '=' padding
  const base64Standard = cleaned
    .replace(/\s+/g, '')
    .replace(/-/g, '+')
    .replace(/_/g, '/');
  const padRemainder = base64Standard.length % 4;
  const paddedBase64 =
    padRemainder === 0 ? base64Standard : base64Standard + '='.repeat(4 - padRemainder);

  try {
    const decodedJsonText = Buffer.from(paddedBase64, 'base64').toString('utf8').trim();
    if (!decodedJsonText.startsWith('{')) {
      return {
        token: '',
        configured: false,
        appId: '',
        error:
          "Invalid UPLOADTHING_TOKEN. Paste ONLY the base64 token value (starting with 'eyJ...') from UploadThing Dashboard -> API Keys, without 'UPLOADTHING_TOKEN=' or quotes.",
      };
    }
    const parsed = JSON.parse(decodedJsonText);
    const canonical = Buffer.from(decodedJsonText, 'utf8').toString('base64');
    return validateParsedPayload(parsed, canonical);
  } catch {
    return {
      token: '',
      configured: false,
      appId: '',
      error:
        "Invalid UPLOADTHING_TOKEN. Paste ONLY the base64 token value (starting with 'eyJ...') from UploadThing Dashboard -> API Keys, without 'UPLOADTHING_TOKEN=' or quotes.",
    };
  }
}

function resolveUploadThingConfig(): {
  token: string;
  configured: boolean;
  appId: string;
  error: string;
  maxFileSize: ValidUploadThingFileSize;
  maxFileSizeBytes: number;
  maxFileSizeLabel: string;
} {
  const validated = normalizeAndValidateUploadThingToken(process.env.UPLOADTHING_TOKEN || '', {
    secret: process.env.UPLOADTHING_SECRET || process.env.UPLOADTHING_API_KEY || '',
    appId: process.env.UPLOADTHING_APP_ID || '',
    region: process.env.UPLOADTHING_REGION || process.env.UPLOADTHING_REGIONS || '',
  });
  if (validated.configured && validated.token) {
    process.env.UPLOADTHING_TOKEN = validated.token;
  } else if (validated.error) {
    console.warn(`[UploadThing] ${validated.error}`);
  }

  const tier = parseRequestedUploadThingSize(process.env.UPLOADTHING_MAX_FILE_SIZE || '2GB');

  return {
    token: validated.token,
    configured: validated.configured,
    appId: validated.appId,
    error: validated.error,
    maxFileSize: tier.size,
    maxFileSizeBytes: tier.bytes,
    maxFileSizeLabel: tier.label,
  };
}

const {
  token: UPLOADTHING_TOKEN,
  configured: isUploadThingConfigured,
  appId: UT_APP_ID,
  error: UPLOADTHING_CONFIG_ERROR,
  maxFileSize: UT_MAX_FILE_SIZE,
  maxFileSizeBytes: UT_MAX_FILE_SIZE_BYTES,
  maxFileSizeLabel: UT_MAX_FILE_SIZE_LABEL,
} = resolveUploadThingConfig();

const utapi = isUploadThingConfigured ? new UTApi({ token: UPLOADTHING_TOKEN }) : null;

const MAX_FILE_SIZE_BYTES = isUploadThingConfigured
  ? UT_MAX_FILE_SIZE_BYTES
  : 6 * 1024 * 1024 * 1024; // 6 GB local disk limit
const MAX_FILE_SIZE_LABEL = isUploadThingConfigured ? UT_MAX_FILE_SIZE_LABEL : '6 GB';

function normalizeSupabaseUrl(raw: string): string {
  const cleaned = stripQuotesAndSpace(raw);
  if (!cleaned) return '';

  const dashboardMatch = cleaned.match(/supabase\.com\/(?:dashboard\/)?project\/([a-z0-9]{10,40})/i);
  if (dashboardMatch) {
    return `https://${dashboardMatch[1].toLowerCase()}.supabase.co`;
  }

  if (/^[a-z0-9]{15,32}$/i.test(cleaned)) {
    return `https://${cleaned.toLowerCase()}.supabase.co`;
  }

  const withScheme = /^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`;
  try {
    const parsed = new URL(withScheme);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '';
  }
}

function resolveSupabaseCredentials(): { url: string; anonKey: string } {
  let rawUrl = stripQuotesAndSpace(
    process.env.SUPABASE_URL ||
      process.env.VITE_SUPABASE_URL ||
      process.env.NEXT_PUBLIC_SUPABASE_URL ||
      ''
  );
  let rawKey = stripQuotesAndSpace(
    process.env.SUPABASE_ANON_KEY ||
      process.env.VITE_SUPABASE_ANON_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
      process.env.SUPABASE_PUBLISHABLE_KEY ||
      process.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY ||
      ''
  );

  const urlLooksLikeKey =
    rawUrl.startsWith('eyJ') || rawUrl.startsWith('sb_publishable_') || rawUrl.startsWith('sb_secret_');
  const keyLooksLikeUrl =
    rawKey.startsWith('http://') || rawKey.startsWith('https://') || rawKey.includes('supabase.');
  if (urlLooksLikeKey && keyLooksLikeUrl) {
    const temp = rawUrl;
    rawUrl = rawKey;
    rawKey = temp;
  }

  return {
    url: normalizeSupabaseUrl(rawUrl),
    anonKey: rawKey,
  };
}

const { url: SUPABASE_URL, anonKey: SUPABASE_ANON_KEY } = resolveSupabaseCredentials();
const TOKEN_SIGNING_SECRET = crypto
  .createHash('sha256')
  .update(`assetvault:${SUPABASE_URL}:${SUPABASE_ANON_KEY}:${process.env.SESSION_SECRET || 'av-stateless-v1'}`)
  .digest();

const STORAGE_ROOT = IS_VERCEL
  ? path.join('/tmp', 'assetvault-storage')
  : path.resolve(process.cwd(), 'storage');
const UPLOADS_DIR = path.resolve(STORAGE_ROOT, 'uploads');
const TEMP_DIR = path.resolve(STORAGE_ROOT, '.tmp');
const DB_PATH = path.resolve(STORAGE_ROOT, 'assetvault.db');

fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(TEMP_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS app_users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS app_sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS user_buckets (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    slug TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(user_id, slug)
  );

  CREATE TABLE IF NOT EXISTS user_files (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    bucket_id TEXT NOT NULL DEFAULT '',
    file_name TEXT NOT NULL,
    folder_path TEXT NOT NULL DEFAULT '',
    storage_key TEXT NOT NULL,
    mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
    size_bytes INTEGER NOT NULL DEFAULT 0,
    is_folder INTEGER NOT NULL DEFAULT 0,
    public_url TEXT NOT NULL DEFAULT '',
    storage_backend TEXT NOT NULL DEFAULT 'disk',
    ut_file_key TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_user_buckets_owner
    ON user_buckets (user_id, created_at DESC);

  CREATE INDEX IF NOT EXISTS idx_user_files_owner_folder
    ON user_files (user_id, folder_path, is_folder DESC, created_at DESC);

  CREATE INDEX IF NOT EXISTS idx_user_files_storage_key
    ON user_files (storage_key);

  CREATE TABLE IF NOT EXISTS upload_sessions (
    upload_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    bucket_id TEXT NOT NULL,
    bucket_slug TEXT NOT NULL,
    file_name TEXT NOT NULL,
    folder_path TEXT NOT NULL,
    storage_key TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    file_size INTEGER NOT NULL,
    temp_file_path TEXT NOT NULL,
    last_activity_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS upload_parts (
    upload_id TEXT NOT NULL,
    part_number INTEGER NOT NULL,
    byte_count INTEGER NOT NULL,
    PRIMARY KEY (upload_id, part_number)
  );

  CREATE TABLE IF NOT EXISTS user_tombstones (
    user_id TEXT NOT NULL,
    item_type TEXT NOT NULL,
    item_key TEXT NOT NULL,
    deleted_at_ms INTEGER NOT NULL,
    PRIMARY KEY (user_id, item_type, item_key)
  );
`);

try {
  db.exec(`ALTER TABLE user_files ADD COLUMN bucket_id TEXT NOT NULL DEFAULT ''`);
} catch {
  // Column already exists
}
try {
  db.exec(`ALTER TABLE user_files ADD COLUMN ut_file_key TEXT NOT NULL DEFAULT ''`);
} catch {
  // Column already exists
}
db.exec(
  `CREATE INDEX IF NOT EXISTS idx_user_files_bucket ON user_files (user_id, bucket_id, folder_path, is_folder DESC, created_at DESC)`
);

const isSupabaseConfigured =
  (SUPABASE_URL.startsWith('https://') || SUPABASE_URL.startsWith('http://')) &&
  Boolean(SUPABASE_ANON_KEY);

const supabaseAuthClient = isSupabaseConfigured
  ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    })
  : null;

interface AuthenticatedUser {
  id: string;
  email: string;
  displayName: string;
}

interface AuthedRequest extends Request {
  user?: AuthenticatedUser;
}

interface DbUserRow {
  id: string;
  email: string;
  display_name: string;
  password_hash: string;
  created_at: string;
}

interface DbBucketRow {
  id: string;
  user_id: string;
  name: string;
  slug: string;
  created_at: string;
}

interface DbFileRow {
  id: string;
  user_id: string;
  bucket_id: string;
  file_name: string;
  folder_path: string;
  storage_key: string;
  mime_type: string;
  size_bytes: number;
  is_folder: number;
  public_url: string;
  storage_backend: string;
  ut_file_key: string;
  created_at: string;
}

interface UploadSession {
  uploadId: string;
  userId: string;
  bucketId: string;
  bucketSlug: string;
  fileName: string;
  folderPath: string;
  storageKey: string;
  mimeType: string;
  fileSize: number;
  partBytes: Map<number, number>;
  tempFilePath: string;
  lastActivityAt: number;
}

const activeUploads = new Map<string, UploadSession>();

if (!IS_VERCEL) {
  setInterval(async () => {
    const now = Date.now();
    const maxIdleMs = 6 * 60 * 60 * 1000;
    for (const [uploadId, session] of activeUploads.entries()) {
      if (now - session.lastActivityAt > maxIdleMs) {
        activeUploads.delete(uploadId);
        await fs.promises.unlink(session.tempFilePath).catch(() => undefined);
      }
    }
    db.prepare('DELETE FROM app_sessions WHERE expires_at < ?').run(now);
  }, 15 * 60 * 1000).unref();
}

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password: string, storedHash: string): boolean {
  const [salt, keyHex] = storedHash.split(':');
  if (!salt || !keyHex) return false;
  const keyBuffer = Buffer.from(keyHex, 'hex');
  const derived = crypto.scryptSync(password, salt, 64);
  if (keyBuffer.length !== derived.length) return false;
  return crypto.timingSafeEqual(keyBuffer, derived);
}

function hashSessionToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function signStatelessToken(user: AuthenticatedUser): string {
  const payload = {
    sub: user.id,
    email: user.email,
    displayName: user.displayName,
    exp: Date.now() + SESSION_TTL_MS,
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', TOKEN_SIGNING_SECRET)
    .update(encodedPayload)
    .digest('base64url');
  return `av1.${encodedPayload}.${sig}`;
}

function verifyStatelessToken(token: string): AuthenticatedUser | null {
  if (!token.startsWith('av1.')) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const encodedPayload = parts[1];
  const providedSig = parts[2];
  if (!encodedPayload || !providedSig) return null;

  const expectedSig = crypto
    .createHmac('sha256', TOKEN_SIGNING_SECRET)
    .update(encodedPayload)
    .digest('base64url');

  const bufA = Buffer.from(providedSig, 'utf8');
  const bufB = Buffer.from(expectedSig, 'utf8');
  if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
    return null;
  }

  try {
    const decoded = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')) as {
      sub?: string;
      email?: string;
      displayName?: string;
      exp?: number;
    };
    if (!decoded.sub || !decoded.email || !decoded.exp || decoded.exp <= Date.now()) {
      return null;
    }
    return {
      id: decoded.sub,
      email: decoded.email,
      displayName: decoded.displayName || decoded.email.split('@')[0] || 'User',
    };
  } catch {
    return null;
  }
}

function createServerSession(user: AuthenticatedUser): string {
  const signedToken = signStatelessToken(user);
  try {
    const tokenHash = hashSessionToken(signedToken);
    const expiresAt = Date.now() + SESSION_TTL_MS;
    db.prepare(
      'INSERT OR REPLACE INTO app_sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)'
    ).run(tokenHash, user.id, expiresAt, new Date().toISOString());
  } catch {
    // Ignore local SQLite write errors in ephemeral serverless environments
  }
  return signedToken;
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

function isHttpsRequest(req: Request): boolean {
  const forwardedProto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim();
  return req.secure || forwardedProto === 'https';
}

function setSessionCookie(req: Request, res: Response, token: string): void {
  const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    `Max-Age=${maxAgeSec}`,
    'HttpOnly',
  ];
  if (isHttpsRequest(req)) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req: Request, res: Response): void {
  const parts = [`${SESSION_COOKIE_NAME}=`, 'Path=/', 'Max-Age=0', 'HttpOnly'];
  if (isHttpsRequest(req)) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function sanitizeFileName(rawName: string): string {
  const base = path
    .basename(rawName || 'file')
    .replace(/[\0<>:"/\\|?*#%?\x00-\x1f]/g, '_')
    .trim();
  const cleaned = base.replace(/^\.+/, '').slice(0, 200);
  return cleaned || 'asset.bin';
}

function sanitizeBucketSlug(rawName: string): string {
  const slug = rawName
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || `storage-${crypto.randomBytes(3).toString('hex')}`;
}

function sanitizeFolderPath(rawFolder: string): string {
  if (!rawFolder) return '';
  return rawFolder
    .split('/')
    .map((seg) => seg.trim())
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..')
    .map((seg) => seg.replace(/[\0<>:"\\|?*\x00-\x1f]/g, '_').slice(0, 80))
    .filter((seg) => seg.length > 0)
    .join('/');
}

function resolveSafeDiskPath(baseDir: string, ...segments: string[]): string {
  const joined = path.resolve(baseDir, ...segments);
  const normalizedBase = baseDir.endsWith(path.sep) ? baseDir : baseDir + path.sep;
  if (joined !== baseDir && !joined.startsWith(normalizedBase)) {
    throw new Error('Path traversal rejected');
  }
  return joined;
}

function inferMimeType(fileName: string, clientMime?: string): string {
  const ext = path.extname(fileName).toLowerCase();
  const mimeMap: Record<string, string> = {
    '.glb': 'model/gltf-binary',
    '.gltf': 'model/gltf+json',
    '.fbx': 'application/octet-stream',
    '.obj': 'text/plain; charset=utf-8',
    '.usdz': 'model/vnd.usdz+zip',
    '.stl': 'model/stl',
    '.dae': 'model/vnd.collada+xml',
    '.ply': 'application/octet-stream',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.ogg': 'audio/ogg',
    '.flac': 'audio/flac',
    '.m4a': 'audio/mp4',
    '.aac': 'audio/aac',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mov': 'video/quicktime',
    '.zip': 'application/zip',
    '.gz': 'application/gzip',
    '.tar': 'application/x-tar',
    '.7z': 'application/x-7z-compressed',
    '.rar': 'application/vnd.rar',
    '.wasm': 'application/wasm',
    '.json': 'application/json; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8',
    '.pdf': 'application/pdf',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.hdr': 'application/octet-stream',
    '.exr': 'application/octet-stream',
    '.ktx2': 'image/ktx2',
    '.bin': 'application/octet-stream',
  };
  if (mimeMap[ext]) return mimeMap[ext];
  if (clientMime && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(clientMime)) {
    return clientMime;
  }
  return 'application/octet-stream';
}

function isLocalHostHeader(host: string): boolean {
  const hostname = host.split(':')[0]?.toLowerCase() || '';
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '0.0.0.0';
}

function getPublicBaseUrl(req: Request): string {
  const envPublic = (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (envPublic.startsWith('http://') || envPublic.startsWith('https://')) {
    return envPublic;
  }

  const forwardedProto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim();
  const forwardedHost = (req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim();
  const rawHost = forwardedHost || req.get('host') || '';

  if (rawHost && !isLocalHostHeader(rawHost)) {
    const proto = forwardedProto || 'https';
    return `${proto}://${rawHost}`;
  }

  const originHeader = (req.headers.origin || '').trim();
  if (originHeader.startsWith('http://') || originHeader.startsWith('https://')) {
    try {
      const parsedOrigin = new URL(originHeader);
      if (!isLocalHostHeader(parsedOrigin.host) || !rawHost) {
        return parsedOrigin.origin;
      }
    } catch {
      // Ignore malformed origin
    }
  }

  const refererHeader = (req.headers.referer || '').trim();
  if (refererHeader.startsWith('http://') || refererHeader.startsWith('https://')) {
    try {
      const parsedReferer = new URL(refererHeader);
      if (!isLocalHostHeader(parsedReferer.host)) {
        return parsedReferer.origin;
      }
    } catch {
      // Ignore malformed referer
    }
  }

  const appUrl = (process.env.APP_URL || '').trim();
  if (appUrl.startsWith('http://') || appUrl.startsWith('https://')) {
    return appUrl.replace(/\/+$/, '');
  }

  if (rawHost) {
    const proto = forwardedProto || req.protocol || 'http';
    return `${proto}://${rawHost}`;
  }

  return `http://localhost:${PORT}`;
}

function buildPublicFileUrl(req: Request, storageKey: string): string {
  const base = getPublicBaseUrl(req);
  const encodedPath = storageKey
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
  return `${base}/files/${encodedPath}`;
}

function isTrustedUploadThingUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'ufs.sh' ||
      host.endsWith('.ufs.sh') ||
      host === 'utfs.io' ||
      host.endsWith('.utfs.io') ||
      host === 'uploadthing.com' ||
      host.endsWith('.uploadthing.com')
    );
  } catch {
    return false;
  }
}

function serializeFileRow(req: Request, row: DbFileRow) {
  const isFolder = Boolean(row.is_folder);
  const isUploadThing = row.storage_backend === 'uploadthing' || isTrustedUploadThingUrl(row.public_url);

  return {
    id: row.id,
    user_id: row.user_id,
    bucket_id: row.bucket_id || '',
    file_name: row.file_name,
    folder_path: row.folder_path,
    storage_key: row.storage_key,
    mime_type: row.mime_type,
    size_bytes: Number(row.size_bytes),
    is_folder: isFolder,
    public_url: isFolder
      ? ''
      : isUploadThing && isTrustedUploadThingUrl(row.public_url)
        ? row.public_url
        : buildPublicFileUrl(req, row.storage_key),
    storage_backend: isUploadThing ? ('uploadthing' as const) : ('disk' as const),
    created_at: row.created_at,
  };
}

const lastUploadThingSyncAt = new Map<string, number>();
const inFlightUserSyncs = new Map<string, Promise<void>>();
const userManifestWriteQueue = new Map<string, Promise<void>>();
let authVaultSyncedAt = 0;

const VAULT_MANIFEST_PREFIX = 'av_manifest:';
const AUTH_VAULT_PREFIX = 'av_auth_vault:';
const TOMBSTONE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function extractUploadThingVaultKeyMaterial(): Buffer {
  if (UPLOADTHING_TOKEN) {
    try {
      const decoded = JSON.parse(Buffer.from(UPLOADTHING_TOKEN, 'base64').toString('utf8')) as {
        apiKey?: string;
        appId?: string;
      };
      if (decoded.apiKey) {
        return crypto
          .createHash('sha256')
          .update(`av-vault-enc:${decoded.apiKey}:${decoded.appId || UT_APP_ID}`)
          .digest();
      }
    } catch {
      // Fallback to token hash
    }
    return crypto.createHash('sha256').update(`av-vault-enc:${UPLOADTHING_TOKEN}`).digest();
  }
  return crypto.createHash('sha256').update(TOKEN_SIGNING_SECRET).digest();
}

const VAULT_KEY_MATERIAL = extractUploadThingVaultKeyMaterial();

function deriveVaultEncryptionKey(scope: string): Buffer {
  return crypto.createHmac('sha256', VAULT_KEY_MATERIAL).update(scope).digest();
}

function encryptVaultPayload(scope: string, payload: unknown): string {
  const key = deriveVaultEncryptionKey(scope);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: ciphertext.toString('base64'),
  });
}

function decryptVaultPayload<T>(scope: string, rawJson: string): T | null {
  try {
    const parsed = JSON.parse(rawJson) as {
      v?: number;
      iv?: string;
      tag?: string;
      data?: string;
    };
    if (
      !parsed ||
      parsed.v !== 1 ||
      typeof parsed.iv !== 'string' ||
      typeof parsed.tag !== 'string' ||
      typeof parsed.data !== 'string'
    ) {
      return null;
    }
    const key = deriveVaultEncryptionKey(scope);
    const iv = Buffer.from(parsed.iv, 'base64');
    const tag = Buffer.from(parsed.tag, 'base64');
    const ciphertext = Buffer.from(parsed.data, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    return JSON.parse(plaintext) as T;
  } catch {
    return null;
  }
}

function isInternalVaultCustomId(customId: string | null | undefined): boolean {
  if (!customId || typeof customId !== 'string') return false;
  return customId.startsWith(VAULT_MANIFEST_PREFIX) || customId.startsWith(AUTH_VAULT_PREFIX);
}

function getUserUploadThingCustomIdPrefix(userId: string): string {
  const userHash = crypto.createHash('sha256').update(userId).digest('hex').slice(0, 8);
  return `av_${userHash}:`;
}

function getUserVaultManifestPrefix(userId: string): string {
  const userHash = crypto.createHash('sha256').update(userId).digest('hex').slice(0, 8);
  return `${VAULT_MANIFEST_PREFIX}${userHash}:`;
}

function buildUserVaultManifestCustomId(userId: string): string {
  const prefix = getUserVaultManifestPrefix(userId);
  return `${prefix}${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
}

function buildUploadThingCustomId(userId: string, bucketSlug: string): string {
  const prefix = getUserUploadThingCustomIdPrefix(userId);
  const safeSlug = sanitizeBucketSlug(bucketSlug).replace(/:/g, '-').slice(0, 28);
  const uniqueSuffix = crypto.randomBytes(4).toString('hex');
  return `${prefix}${safeSlug}:${uniqueSuffix}`;
}

function parseBucketSlugFromCustomId(customId: string, prefix: string): string {
  const remainder = customId.slice(prefix.length);
  const parts = remainder.split(':');
  // Legacy format was av_<hash>:<uuid> (1 part without extra colon)
  if (parts.length < 2 || !parts[0]) {
    return '';
  }
  return sanitizeBucketSlug(parts[0]);
}

function formatBucketDisplayName(slug: string): string {
  if (!slug || slug === 'cloud-storage') return 'Cloud Storage';
  const words = slug.split(/[-_]+/).filter(Boolean);
  if (words.length === 0) return 'Cloud Storage';
  return words
    .map((w, idx) => (idx === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w))
    .join(' ')
    .slice(0, 60);
}

interface RemoteUploadThingFileEntry {
  name: string;
  size: number;
  customId: string | null;
  key: string;
  id: string;
  status: 'Deletion Pending' | 'Failed' | 'Uploaded' | 'Uploading';
  uploadedAt: number;
}

interface VaultManifestV1 {
  v: 1;
  userId: string;
  updatedAt: string;
  updatedAtMs: number;
  buckets: Array<{
    id: string;
    name: string;
    slug: string;
    created_at: string;
  }>;
  folders: Array<{
    id: string;
    bucket_id: string;
    file_name: string;
    folder_path: string;
    storage_key: string;
    created_at: string;
  }>;
  files: Array<{
    id: string;
    bucket_id: string;
    file_name: string;
    folder_path: string;
    storage_key: string;
    mime_type: string;
    size_bytes: number;
    public_url: string;
    ut_file_key: string;
    created_at: string;
  }>;
  deletedBucketIds?: Array<{ id: string; deletedAtMs: number }>;
  deletedFileKeys?: Array<{ utKey: string; deletedAtMs: number }>;
}

interface AuthVaultV1 {
  v: 1;
  updatedAtMs: number;
  users: DbUserRow[];
}

function recordUserTombstone(
  userId: string,
  itemType: 'bucket' | 'file',
  itemKey: string
): void {
  if (!itemKey) return;
  try {
    db.prepare(
      `INSERT INTO user_tombstones (user_id, item_type, item_key, deleted_at_ms)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id, item_type, item_key) DO UPDATE SET deleted_at_ms = excluded.deleted_at_ms`
    ).run(userId, itemType, itemKey, Date.now());
  } catch {
    // Ignore tombstone persistence error
  }
}

function clearUserTombstone(userId: string, itemType: 'bucket' | 'file', itemKey: string): void {
  if (!itemKey) return;
  try {
    db.prepare(
      'DELETE FROM user_tombstones WHERE user_id = ? AND item_type = ? AND item_key = ?'
    ).run(userId, itemType, itemKey);
  } catch {
    // Ignore
  }
}

async function listAllUploadThingFiles(
  utClient: NonNullable<typeof utapi>
): Promise<{ files: RemoteUploadThingFileEntry[]; complete: boolean }> {
  const allFiles: RemoteUploadThingFileEntry[] = [];
  const seenKeys = new Set<string>();
  const pageSize = 500;
  let offset = 0;
  let hasMore = true;

  for (let page = 0; page < 10 && hasMore; page += 1) {
    const res = await utClient.listFiles({ limit: pageSize, offset });
    const batch = res.files || [];
    for (const f of batch) {
      if (f && f.key && !seenKeys.has(f.key)) {
        seenKeys.add(f.key);
        allFiles.push(f);
      }
    }
    hasMore = Boolean(res.hasMore) && batch.length > 0;
    offset += batch.length;
  }

  return { files: allFiles, complete: !hasMore };
}

async function fetchTrustedUploadThingText(
  utClient: NonNullable<typeof utapi>,
  fileKey: string
): Promise<string | null> {
  const candidateUrls: string[] = [];
  if (UT_APP_ID) {
    candidateUrls.push(`https://${UT_APP_ID}.ufs.sh/f/${encodeURIComponent(fileKey)}`);
  }
  try {
    const urlsRes = await utClient.getFileUrls(fileKey);
    for (const entry of urlsRes.data || []) {
      if (entry.url && !candidateUrls.includes(entry.url)) {
        candidateUrls.push(entry.url);
      }
    }
  } catch {
    // Fallback to direct UFS CDN URL
  }

  for (const url of candidateUrls) {
    if (!isTrustedUploadThingUrl(url)) continue;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const res = await fetch(url, { signal: controller.signal, redirect: 'follow' });
      clearTimeout(timer);
      if (res.ok) {
        return await res.text();
      }
    } catch {
      // Try next URL
    }
  }
  return null;
}

function buildUserManifestSnapshot(userId: string): VaultManifestV1 {
  const cutoff = Date.now() - TOMBSTONE_RETENTION_MS;
  db.prepare('DELETE FROM user_tombstones WHERE user_id = ? AND deleted_at_ms < ?').run(
    userId,
    cutoff
  );

  const buckets = db
    .prepare('SELECT id, name, slug, created_at FROM user_buckets WHERE user_id = ? ORDER BY created_at DESC')
    .all(userId) as unknown as Array<{
    id: string;
    name: string;
    slug: string;
    created_at: string;
  }>;

  const folders = db
    .prepare(
      `SELECT id, bucket_id, file_name, folder_path, storage_key, created_at
       FROM user_files
       WHERE user_id = ? AND is_folder = 1
       ORDER BY created_at DESC`
    )
    .all(userId) as unknown as Array<{
    id: string;
    bucket_id: string;
    file_name: string;
    folder_path: string;
    storage_key: string;
    created_at: string;
  }>;

  const files = db
    .prepare(
      `SELECT id, bucket_id, file_name, folder_path, storage_key, mime_type, size_bytes, public_url, ut_file_key, created_at
       FROM user_files
       WHERE user_id = ? AND is_folder = 0 AND storage_backend = 'uploadthing' AND ut_file_key != ''
       ORDER BY created_at DESC`
    )
    .all(userId) as unknown as Array<{
    id: string;
    bucket_id: string;
    file_name: string;
    folder_path: string;
    storage_key: string;
    mime_type: string;
    size_bytes: number;
    public_url: string;
    ut_file_key: string;
    created_at: string;
  }>;

  const tombstoneRows = db
    .prepare('SELECT item_type, item_key, deleted_at_ms FROM user_tombstones WHERE user_id = ?')
    .all(userId) as unknown as Array<{
    item_type: string;
    item_key: string;
    deleted_at_ms: number;
  }>;

  return {
    v: 1,
    userId,
    updatedAt: new Date().toISOString(),
    updatedAtMs: Date.now(),
    buckets,
    folders,
    files: files.map((f) => ({
      ...f,
      size_bytes: Number(f.size_bytes || 0),
    })),
    deletedBucketIds: tombstoneRows
      .filter((t) => t.item_type === 'bucket')
      .map((t) => ({ id: t.item_key, deletedAtMs: Number(t.deleted_at_ms) })),
    deletedFileKeys: tombstoneRows
      .filter((t) => t.item_type === 'file')
      .map((t) => ({ utKey: t.item_key, deletedAtMs: Number(t.deleted_at_ms) })),
  };
}

function applyVaultManifestToDb(userId: string, manifest: VaultManifestV1): void {
  if (!manifest || manifest.v !== 1 || manifest.userId !== userId) return;

  const now = Date.now();
  const cutoff = now - TOMBSTONE_RETENTION_MS;

  for (const t of manifest.deletedBucketIds || []) {
    if (t.id && Number(t.deletedAtMs || 0) > cutoff) {
      db.prepare(
        `INSERT INTO user_tombstones (user_id, item_type, item_key, deleted_at_ms)
         VALUES (?, 'bucket', ?, ?)
         ON CONFLICT(user_id, item_type, item_key) DO UPDATE SET deleted_at_ms = MAX(user_tombstones.deleted_at_ms, excluded.deleted_at_ms)`
      ).run(userId, t.id, Number(t.deletedAtMs));
    }
  }
  for (const t of manifest.deletedFileKeys || []) {
    if (t.utKey && Number(t.deletedAtMs || 0) > cutoff) {
      db.prepare(
        `INSERT INTO user_tombstones (user_id, item_type, item_key, deleted_at_ms)
         VALUES (?, 'file', ?, ?)
         ON CONFLICT(user_id, item_type, item_key) DO UPDATE SET deleted_at_ms = MAX(user_tombstones.deleted_at_ms, excluded.deleted_at_ms)`
      ).run(userId, t.utKey, Number(t.deletedAtMs));
    }
  }

  const tombstones = db
    .prepare('SELECT item_type, item_key FROM user_tombstones WHERE user_id = ?')
    .all(userId) as unknown as Array<{ item_type: string; item_key: string }>;
  const deletedBucketIds = new Set(tombstones.filter((t) => t.item_type === 'bucket').map((t) => t.item_key));
  const deletedFileKeys = new Set(tombstones.filter((t) => t.item_type === 'file').map((t) => t.item_key));

  for (const delId of deletedBucketIds) {
    db.prepare('DELETE FROM user_files WHERE user_id = ? AND bucket_id = ?').run(userId, delId);
    db.prepare('DELETE FROM user_buckets WHERE id = ? AND user_id = ?').run(delId, userId);
  }
  for (const delKey of deletedFileKeys) {
    db.prepare('DELETE FROM user_files WHERE user_id = ? AND ut_file_key = ?').run(userId, delKey);
  }

  for (const b of manifest.buckets || []) {
    if (!b.id || !b.name || !b.slug || deletedBucketIds.has(b.id)) continue;
    const existingById = db
      .prepare('SELECT id FROM user_buckets WHERE id = ? AND user_id = ?')
      .get(b.id, userId) as unknown as { id: string } | undefined;

    if (!existingById) {
      const slugConflict = db
        .prepare('SELECT id FROM user_buckets WHERE user_id = ? AND slug = ?')
        .get(userId, b.slug) as unknown as { id: string } | undefined;

      const resolvedSlug = slugConflict
        ? `${b.slug.slice(0, 50)}-${b.id.slice(0, 6)}`
        : b.slug;

      db.prepare(
        'INSERT OR IGNORE INTO user_buckets (id, user_id, name, slug, created_at) VALUES (?, ?, ?, ?, ?)'
      ).run(b.id, userId, b.name, resolvedSlug, b.created_at || new Date().toISOString());
    }
  }

  const validBucketIds = new Set(
    (
      db.prepare('SELECT id FROM user_buckets WHERE user_id = ?').all(userId) as unknown as Array<{
        id: string;
      }>
    ).map((r) => r.id)
  );

  for (const folder of manifest.folders || []) {
    if (!folder.id || !folder.bucket_id || !folder.file_name || !validBucketIds.has(folder.bucket_id)) {
      continue;
    }
    const normalizedFolderPath = sanitizeFolderPath(folder.folder_path || '');
    const duplicateFolder = db
      .prepare(
        `SELECT id FROM user_files
         WHERE user_id = ? AND bucket_id = ? AND folder_path = ? AND file_name = ? AND is_folder = 1`
      )
      .get(userId, folder.bucket_id, normalizedFolderPath, folder.file_name);

    if (!duplicateFolder) {
      db.prepare(
        `INSERT OR IGNORE INTO user_files
          (id, user_id, bucket_id, file_name, folder_path, storage_key, mime_type, size_bytes, is_folder, public_url, storage_backend, ut_file_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'inode/directory', 0, 1, '', 'disk', '', ?)`
      ).run(
        folder.id,
        userId,
        folder.bucket_id,
        folder.file_name,
        normalizedFolderPath,
        folder.storage_key || `${userId}/${folder.bucket_id}/${normalizedFolderPath}/${folder.file_name}`,
        folder.created_at || new Date().toISOString()
      );
    }
  }

  for (const file of manifest.files || []) {
    if (
      !file.ut_file_key ||
      deletedFileKeys.has(file.ut_file_key) ||
      !file.bucket_id ||
      !validBucketIds.has(file.bucket_id)
    ) {
      continue;
    }

    const existingRow = db
      .prepare('SELECT id, bucket_id, folder_path, file_name FROM user_files WHERE user_id = ? AND ut_file_key = ?')
      .get(userId, file.ut_file_key) as unknown as
      | { id: string; bucket_id: string; folder_path: string; file_name: string }
      | undefined;

    const safeFolderPath = sanitizeFolderPath(file.folder_path || '');
    const safeUrl = isTrustedUploadThingUrl(file.public_url)
      ? file.public_url
      : UT_APP_ID
        ? `https://${UT_APP_ID}.ufs.sh/f/${encodeURIComponent(file.ut_file_key)}`
        : '';

    if (!existingRow && safeUrl) {
      db.prepare(
        `INSERT OR IGNORE INTO user_files
          (id, user_id, bucket_id, file_name, folder_path, storage_key, mime_type, size_bytes, is_folder, public_url, storage_backend, ut_file_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'uploadthing', ?, ?)`
      ).run(
        file.id || crypto.randomUUID(),
        userId,
        file.bucket_id,
        file.file_name,
        safeFolderPath,
        file.storage_key || `${userId}/${file.bucket_id}/${file.file_name}`,
        file.mime_type || inferMimeType(file.file_name),
        Number(file.size_bytes || 0),
        safeUrl,
        file.ut_file_key,
        file.created_at || new Date().toISOString()
      );
    } else if (existingRow) {
      // Preserve exact manifest folder/bucket placement when previously discovered via fallback scan
      if (
        existingRow.bucket_id !== file.bucket_id ||
        existingRow.folder_path !== safeFolderPath ||
        existingRow.file_name !== file.file_name
      ) {
        db.prepare(
          'UPDATE user_files SET bucket_id = ?, folder_path = ?, file_name = ? WHERE id = ? AND user_id = ?'
        ).run(file.bucket_id, safeFolderPath, file.file_name, existingRow.id, userId);
      }
    }
  }
}

async function saveUserVaultManifest(
  userId: string,
  utClient: typeof utapi = activeUtApi
): Promise<void> {
  if (!utClient) return;

  const previous = userManifestWriteQueue.get(userId) || Promise.resolve();
  const nextWrite = previous
    .catch(() => undefined)
    .then(async () => {
      const manifestPrefix = getUserVaultManifestPrefix(userId);
      const userHash = crypto.createHash('sha256').update(userId).digest('hex').slice(0, 8);
      const snapshot = buildUserManifestSnapshot(userId);
      const encrypted = encryptVaultPayload(`manifest:${userId}`, snapshot);
      const manifestFile = new UTFile([encrypted], `av-vault-${userHash}.json`, {
        type: 'application/json',
        customId: buildUserVaultManifestCustomId(userId),
      });

      const uploaded = await utClient.uploadFiles(manifestFile);
      const uploadedKey = uploaded?.data?.key || '';
      if (!uploadedKey) return;

      lastUploadThingSyncAt.set(userId, Date.now());

      // Best-effort cleanup of older manifest snapshots for this user
      try {
        const { files } = await listAllUploadThingFiles(utClient);
        const staleKeys = files
          .filter(
            (f) =>
              f.key !== uploadedKey &&
              typeof f.customId === 'string' &&
              f.customId.startsWith(manifestPrefix)
          )
          .map((f) => f.key);
        if (staleKeys.length > 0) {
          await utClient.deleteFiles(staleKeys).catch(() => undefined);
        }
      } catch {
        // Ignore cleanup errors
      }
    });

  userManifestWriteQueue.set(userId, nextWrite);
  try {
    await nextWrite;
  } catch {
    // Non-fatal manifest backup failure
  }
}

async function syncAuthUsersVault(utClient: typeof utapi = activeUtApi): Promise<void> {
  if (!utClient || isSupabaseConfigured) return;
  const countRow = db
    .prepare('SELECT COUNT(*) AS cnt FROM app_users')
    .get() as unknown as { cnt: number } | undefined;
  const now = Date.now();
  if (Number(countRow?.cnt || 0) > 0 && now - authVaultSyncedAt < 15_000) {
    return;
  }
  authVaultSyncedAt = now;

  try {
    const { files } = await listAllUploadThingFiles(utClient);
    const authFiles = files
      .filter(
        (f) =>
          f.status === 'Uploaded' &&
          typeof f.customId === 'string' &&
          f.customId.startsWith(AUTH_VAULT_PREFIX)
      )
      .sort((a, b) => (b.uploadedAt || 0) - (a.uploadedAt || 0));

    for (const authFile of authFiles) {
      const rawText = await fetchTrustedUploadThingText(utClient, authFile.key);
      if (!rawText) continue;
      const decoded = decryptVaultPayload<AuthVaultV1>('auth-vault', rawText);
      if (!decoded || decoded.v !== 1 || !Array.isArray(decoded.users)) continue;

      for (const u of decoded.users) {
        if (!u.id || !u.email || !u.password_hash) continue;
        db.prepare(
          `INSERT OR IGNORE INTO app_users (id, email, display_name, password_hash, created_at)
           VALUES (?, ?, ?, ?, ?)`
        ).run(
          u.id,
          u.email.toLowerCase(),
          u.display_name || u.email.split('@')[0] || 'User',
          u.password_hash,
          u.created_at || new Date().toISOString()
        );
      }
      break;
    }
  } catch {
    // Non-fatal fallback sync
  }
}

async function saveAuthUsersVault(utClient: typeof utapi = activeUtApi): Promise<void> {
  if (!utClient || isSupabaseConfigured) return;
  try {
    const users = db
      .prepare('SELECT id, email, display_name, password_hash, created_at FROM app_users')
      .all() as unknown as DbUserRow[];
    const payload: AuthVaultV1 = {
      v: 1,
      updatedAtMs: Date.now(),
      users,
    };
    const encrypted = encryptVaultPayload('auth-vault', payload);
    const file = new UTFile([encrypted], 'av-auth-vault.json', {
      type: 'application/json',
      customId: `${AUTH_VAULT_PREFIX}${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
    });
    const uploaded = await utClient.uploadFiles(file);
    const uploadedKey = uploaded?.data?.key || '';
    if (!uploadedKey) return;

    const { files } = await listAllUploadThingFiles(utClient);
    const stale = files
      .filter(
        (f) =>
          f.key !== uploadedKey &&
          typeof f.customId === 'string' &&
          f.customId.startsWith(AUTH_VAULT_PREFIX)
      )
      .map((f) => f.key);
    if (stale.length > 0) {
      await utClient.deleteFiles(stale).catch(() => undefined);
    }
  } catch {
    // Non-fatal fallback backup
  }
}

function ensureUserBucketForRequest(
  userId: string,
  bucketId: string,
  bucketNameHint?: string,
  bucketSlugHint?: string
): { id: string; slug: string; name: string } | undefined {
  if (!bucketId || bucketId.length > 128) return undefined;
  const existing = db
    .prepare('SELECT id, slug, name FROM user_buckets WHERE id = ? AND user_id = ?')
    .get(bucketId, userId) as unknown as { id: string; slug: string; name: string } | undefined;

  if (existing) return existing;
  if (!IS_VERCEL && !activeUtApi) return undefined;

  // On ephemeral serverless containers, recreate the user's bucket row when passed from UI state
  const rawName = String(bucketNameHint || bucketSlugHint || '').trim();
  if (!rawName) return undefined;

  const safeName = rawName.slice(0, 60);
  let safeSlug = sanitizeBucketSlug(bucketSlugHint || safeName);
  const slugConflict = db
    .prepare('SELECT id FROM user_buckets WHERE user_id = ? AND slug = ?')
    .get(userId, safeSlug) as unknown as { id: string } | undefined;
  if (slugConflict) {
    safeSlug = `${safeSlug.slice(0, 52)}-${crypto.randomBytes(2).toString('hex')}`;
  }

  db.prepare(
    'INSERT OR IGNORE INTO user_buckets (id, user_id, name, slug, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(bucketId, userId, safeName, safeSlug, new Date().toISOString());

  return db
    .prepare('SELECT id, slug, name FROM user_buckets WHERE id = ? AND user_id = ?')
    .get(bucketId, userId) as unknown as { id: string; slug: string; name: string } | undefined;
}

let activeUtApi: typeof utapi = utapi;

const f = createUploadthing();

export const uploadRouter = {
  assetUploader: f(
    {
      blob: {
        maxFileSize: UT_MAX_FILE_SIZE,
        maxFileCount: 10,
        acl: 'public-read',
      },
    },
    { awaitServerData: false, presignedURLTTL: '6 hours' }
  )
    .middleware(async ({ req, files }) => {
      if (!isUploadThingConfigured) {
        throw new UploadThingError({
          code: 'INTERNAL_SERVER_ERROR',
          message:
            UPLOADTHING_CONFIG_ERROR || 'UploadThing storage is not configured on the server.',
        });
      }

      const user = await resolveRequestUser(req);
      if (!user) {
        throw new UploadThingError({
          code: 'FORBIDDEN',
          message: 'Please sign in to upload files.',
        });
      }

      const bucketIdHeader = req.headers['x-bucket-id'];
      const bucketNameHeader = req.headers['x-bucket-name'];
      const bucketSlugHeader = req.headers['x-bucket-slug'];
      const bucketId = String(
        Array.isArray(bucketIdHeader) ? bucketIdHeader[0] : bucketIdHeader || ''
      ).trim();
      const bucketNameHint = String(
        Array.isArray(bucketNameHeader) ? bucketNameHeader[0] : bucketNameHeader || ''
      ).trim();
      const bucketSlugHint = String(
        Array.isArray(bucketSlugHeader) ? bucketSlugHeader[0] : bucketSlugHeader || ''
      ).trim();

      let bucket = ensureUserBucketForRequest(
        user.id,
        bucketId,
        bucketNameHint,
        bucketSlugHint
      );

      if (!bucket) {
        await syncUserUploadThingAssets(user.id, true);
        bucket = ensureUserBucketForRequest(
          user.id,
          bucketId,
          bucketNameHint,
          bucketSlugHint
        );
      }

      if (!bucket) {
        throw new UploadThingError({
          code: 'BAD_REQUEST',
          message: 'Please create or select a storage bucket first.',
        });
      }

      const folderHeader = req.headers['x-folder-path'];
      const rawFolder = String(Array.isArray(folderHeader) ? folderHeader[0] : folderHeader || '');
      const folderPath = sanitizeFolderPath(rawFolder);

      return {
        userId: user.id,
        bucketId: bucket.id,
        bucketSlug: bucket.slug,
        folderPath,
        [UTFiles]: files.map((file) => ({
          ...file,
          customId: buildUploadThingCustomId(user.id, bucket.slug),
        })),
      };
    })
    .onUploadComplete(() => {
      // Metadata & CDN URLs are persisted synchronously via POST /api/uploads/uploadthing/complete
    }),
};

export type AssetUploadRouter = typeof uploadRouter;

async function deleteUploadThingFiles(fileKeys: string | string[]): Promise<void> {
  if (!activeUtApi) return;
  const keys = (Array.isArray(fileKeys) ? fileKeys : [fileKeys])
    .map((k) => k.trim())
    .filter((k) => k.length > 0);
  if (keys.length === 0) return;

  try {
    await activeUtApi.deleteFiles(keys);
  } catch {
    // Best-effort remote cleanup
  }
}

async function syncUserUploadThingAssets(userId: string, force = false): Promise<void> {
  const utClient = activeUtApi;
  if (!utClient) return;

  const existingBucketCountRow = db
    .prepare('SELECT COUNT(*) AS cnt FROM user_buckets WHERE user_id = ?')
    .get(userId) as unknown as { cnt: number } | undefined;
  const existingFileCountRow = db
    .prepare('SELECT COUNT(*) AS cnt FROM user_files WHERE user_id = ?')
    .get(userId) as unknown as { cnt: number } | undefined;
  const hasAnyLocalData =
    Number(existingBucketCountRow?.cnt || 0) > 0 || Number(existingFileCountRow?.cnt || 0) > 0;

  const now = Date.now();
  const lastSync = lastUploadThingSyncAt.get(userId) || 0;
  // On cold starts / fresh DBs always sync immediately; otherwise rate-limit peer container checks
  if (!force && hasAnyLocalData && (!IS_VERCEL || now - lastSync < 5000)) {
    return;
  }

  const existingPromise = inFlightUserSyncs.get(userId);
  if (existingPromise) {
    await existingPromise;
    return;
  }

  const syncTask = (async () => {
    lastUploadThingSyncAt.set(userId, Date.now());
    try {
      const listResult = await listAllUploadThingFiles(utClient);
      const assetPrefix = getUserUploadThingCustomIdPrefix(userId);
      const manifestPrefix = getUserVaultManifestPrefix(userId);

      // 1. Hydrate from newest encrypted Vault Manifest (restores buckets, empty buckets, folders, and exact file paths)
      const manifestFiles = listResult.files
        .filter(
          (f) =>
            f &&
            f.status === 'Uploaded' &&
            typeof f.customId === 'string' &&
            f.customId.startsWith(manifestPrefix)
        )
        .sort((a, b) => (b.uploadedAt || 0) - (a.uploadedAt || 0));

      let restoredFromManifest = false;
      for (const mFile of manifestFiles) {
        const rawText = await fetchTrustedUploadThingText(utClient, mFile.key);
        if (!rawText) continue;
        const manifest = decryptVaultPayload<VaultManifestV1>(`manifest:${userId}`, rawText);
        if (manifest && manifest.v === 1 && manifest.userId === userId) {
          applyVaultManifestToDb(userId, manifest);
          restoredFromManifest = true;
          break;
        }
      }

      // Clean up superseded manifest copies if more than 1 exists
      if (restoredFromManifest && manifestFiles.length > 1) {
        const staleManifestKeys = manifestFiles.slice(1).map((m) => m.key);
        await utClient.deleteFiles(staleManifestKeys).catch(() => undefined);
      }

      // 2. Reconcile actual UploadThing user asset files (never treating internal vault manifests as user files)
      const userRemoteFiles = listResult.files.filter(
        (file) =>
          file &&
          file.status === 'Uploaded' &&
          typeof file.customId === 'string' &&
          file.customId.startsWith(assetPrefix) &&
          !isInternalVaultCustomId(file.customId)
      );

      const deletedFileRows = db
        .prepare("SELECT item_key FROM user_tombstones WHERE user_id = ? AND item_type = 'file'")
        .all(userId) as unknown as Array<{ item_key: string }>;
      const deletedFileSet = new Set(deletedFileRows.map((r) => r.item_key));

      const existingUtRows = db
        .prepare(
          "SELECT id, ut_file_key, created_at FROM user_files WHERE user_id = ? AND storage_backend = 'uploadthing' AND ut_file_key != ''"
        )
        .all(userId) as unknown as Array<{ id: string; ut_file_key: string; created_at: string }>;

      const existingKeySet = new Set(existingUtRows.map((r) => r.ut_file_key));
      const remoteKeySet = new Set(userRemoteFiles.map((f) => f.key));

      // Prune UploadThing records removed on another Vercel container (only when full paginated list succeeded and record is >45s old)
      if (listResult.complete) {
        for (const localRow of existingUtRows) {
          if (!remoteKeySet.has(localRow.ut_file_key)) {
            const createdMs = Date.parse(localRow.created_at);
            if (!Number.isNaN(createdMs) && Date.now() - createdMs > 45_000) {
              db.prepare('DELETE FROM user_files WHERE id = ? AND user_id = ?').run(
                localRow.id,
                userId
              );
            }
          }
        }
      }

      const missingRemoteFiles = userRemoteFiles.filter(
        (f) => !existingKeySet.has(f.key) && !deletedFileSet.has(f.key)
      );
      if (missingRemoteFiles.length === 0) return;

      const urlMap = new Map<string, string>();
      if (!UT_APP_ID) {
        try {
          const urlsRes = await utClient.getFileUrls(missingRemoteFiles.map((f) => f.key));
          for (const item of urlsRes.data || []) {
            if (item.key && item.url) {
              urlMap.set(item.key, item.url);
            }
          }
        } catch {
          // Fallback if URL lookup fails
        }
      }

      const resolveOrCreateBucketForSlug = (slugHint: string): DbBucketRow => {
        if (slugHint) {
          const matched = db
            .prepare('SELECT * FROM user_buckets WHERE user_id = ? AND slug = ?')
            .get(userId, slugHint) as unknown as DbBucketRow | undefined;
          if (matched) return matched;

          const bucketId = crypto.randomUUID();
          const createdAt = new Date().toISOString();
          const displayName = formatBucketDisplayName(slugHint);
          db.prepare(
            'INSERT OR IGNORE INTO user_buckets (id, user_id, name, slug, created_at) VALUES (?, ?, ?, ?, ?)'
          ).run(bucketId, userId, displayName, slugHint, createdAt);
          const created = db
            .prepare('SELECT * FROM user_buckets WHERE user_id = ? AND slug = ?')
            .get(userId, slugHint) as unknown as DbBucketRow | undefined;
          if (created) return created;
        }

        const firstBucket = db
          .prepare('SELECT * FROM user_buckets WHERE user_id = ? ORDER BY created_at ASC LIMIT 1')
          .get(userId) as unknown as DbBucketRow | undefined;
        if (firstBucket) return firstBucket;

        const bucketId = crypto.randomUUID();
        const createdAt = new Date().toISOString();
        db.prepare(
          'INSERT INTO user_buckets (id, user_id, name, slug, created_at) VALUES (?, ?, ?, ?, ?)'
        ).run(bucketId, userId, 'Cloud Storage', 'cloud-storage', createdAt);
        return {
          id: bucketId,
          user_id: userId,
          name: 'Cloud Storage',
          slug: 'cloud-storage',
          created_at: createdAt,
        };
      };

      const insertStmt = db.prepare(
        `INSERT INTO user_files
          (id, user_id, bucket_id, file_name, folder_path, storage_key, mime_type, size_bytes, is_folder, public_url, storage_backend, ut_file_key, created_at)
         VALUES (?, ?, ?, ?, '', ?, ?, ?, 0, ?, 'uploadthing', ?, ?)`
      );

      for (const remoteFile of missingRemoteFiles) {
        const slugHint = parseBucketSlugFromCustomId(remoteFile.customId || '', assetPrefix);
        const bucket = resolveOrCreateBucketForSlug(slugHint);
        const displayName = sanitizeFileName(remoteFile.name);
        const storageKey = [userId, bucket.slug, displayName].join('/');
        const cdnUrl = UT_APP_ID
          ? `https://${UT_APP_ID}.ufs.sh/f/${encodeURIComponent(remoteFile.key)}`
          : urlMap.get(remoteFile.key) || `https://utfs.io/f/${encodeURIComponent(remoteFile.key)}`;

        insertStmt.run(
          crypto.randomUUID(),
          userId,
          bucket.id,
          displayName,
          storageKey,
          inferMimeType(displayName),
          Number(remoteFile.size || 0),
          cdnUrl,
          remoteFile.key,
          remoteFile.uploadedAt
            ? new Date(remoteFile.uploadedAt).toISOString()
            : new Date().toISOString()
        );
      }
    } catch {
      // Non-fatal cold-start sync
    } finally {
      inFlightUserSyncs.delete(userId);
    }
  })();

  inFlightUserSyncs.set(userId, syncTask);
  await syncTask;
}

function verifyMutationOrigin(req: Request): boolean {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return true;
  if (req.headers.authorization?.startsWith('Bearer ')) return true;
  if (req.headers['x-requested-with'] === 'AssetVault') return true;
  const origin = req.headers.origin;
  const host = (req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim() || req.get('host');
  if (origin && host) {
    try {
      return new URL(origin).host === host;
    } catch {
      return false;
    }
  }
  return false;
}

async function resolveTokenToUser(token: string): Promise<AuthenticatedUser | null> {
  if (!token) return null;

  const statelessUser = verifyStatelessToken(token);
  if (statelessUser) {
    return statelessUser;
  }

  const tokenHash = hashSessionToken(token);
  const sessionRow = db
    .prepare('SELECT user_id, expires_at FROM app_sessions WHERE token_hash = ?')
    .get(tokenHash) as unknown as { user_id: string; expires_at: number } | undefined;

  if (sessionRow && sessionRow.expires_at > Date.now()) {
    const userRow = db
      .prepare('SELECT id, email, display_name FROM app_users WHERE id = ?')
      .get(sessionRow.user_id) as unknown as DbUserRow | undefined;

    if (userRow) {
      return {
        id: userRow.id,
        email: userRow.email,
        displayName: userRow.display_name,
      };
    }
  }

  if (supabaseAuthClient) {
    try {
      const { data } = await supabaseAuthClient.auth.getUser(token);
      if (data?.user) {
        const displayName =
          (data.user.user_metadata?.display_name as string | undefined)?.trim() ||
          (data.user.user_metadata?.full_name as string | undefined)?.trim() ||
          data.user.email?.split('@')[0] ||
          'User';
        return {
          id: data.user.id,
          email: data.user.email || '',
          displayName,
        };
      }
    } catch {
      // Ignore invalid Supabase token
    }
  }

  return null;
}

async function resolveRequestUser(req: Request): Promise<AuthenticatedUser | null> {
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    const fromBearer = await resolveTokenToUser(bearer);
    if (fromBearer) return fromBearer;
  }

  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[SESSION_COOKIE_NAME];
  if (cookieToken) {
    const fromCookie = await resolveTokenToUser(cookieToken);
    if (fromCookie) return fromCookie;
  }

  return null;
}

async function requireAuth(req: AuthedRequest, res: Response, next: NextFunction): Promise<void> {
  if (!verifyMutationOrigin(req)) {
    res.status(403).json({ error: 'Cross-origin mutation rejected.' });
    return;
  }

  const user = await resolveRequestUser(req);
  if (!user) {
    res.status(401).json({ error: 'Please sign in to continue.' });
    return;
  }

  req.user = user;
  next();
}

function setPublicCorsHeaders(res: Response): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type, Accept, Origin');
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Content-Length, Content-Range, Accept-Ranges, Content-Type'
  );
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
}

export async function createApp(options?: { utapiOverride?: typeof utapi }): Promise<Express> {
  if (options && 'utapiOverride' in options) {
    activeUtApi = options.utapiOverride ?? null;
  } else {
    activeUtApi = utapi;
  }
  const app = express();
  app.set('trust proxy', true);

  app.use('/api', (req, res, next) => {
    if (
      req.path === '/uploadthing' ||
      req.path.startsWith('/uploadthing/') ||
      req.path === '/uploads/direct' ||
      (req.path.startsWith('/uploads/') && req.path.endsWith('/chunk'))
    ) {
      return next();
    }
    express.json({ limit: '1mb' })(req, res, next);
  });

  if (isUploadThingConfigured) {
    app.use('/api/uploadthing', (req: Request, _res: Response, next: NextFunction) => {
      // Ensure reverse proxy headers are single values and JSON content-type is clean for UploadThing's SDK
      const rawProto = req.headers['x-forwarded-proto'];
      if (typeof rawProto === 'string' && rawProto.includes(',')) {
        req.headers['x-forwarded-proto'] = rawProto.split(',')[0].trim();
      }
      const rawHost = req.headers['x-forwarded-host'];
      if (typeof rawHost === 'string' && rawHost.includes(',')) {
        req.headers['x-forwarded-host'] = rawHost.split(',')[0].trim();
      }
      if ('body' in req && typeof req.headers['content-type'] === 'string') {
        if (req.headers['content-type'].toLowerCase().startsWith('application/json')) {
          req.headers['content-type'] = 'application/json';
        }
      }
      next();
    });
    app.use(
      '/api/uploadthing',
      createRouteHandler({
        router: uploadRouter,
        config: {
          token: UPLOADTHING_TOKEN,
          isDev: false,
        },
      })
    );
  } else {
    app.use('/api/uploadthing', (_req: Request, res: Response) => {
      res.status(503).json({
        error:
          UPLOADTHING_CONFIG_ERROR ||
          'UploadThing storage is not configured. Set UPLOADTHING_TOKEN in Secrets or Vercel.',
      });
    });
  }

  app.get('/api/config', (_req: Request, res: Response) => {
    res.json({
      supabaseConfigured: isSupabaseConfigured,
      uploadthingConfigured: isUploadThingConfigured,
      uploadthingError: UPLOADTHING_CONFIG_ERROR || undefined,
      maxFileSizeBytes: MAX_FILE_SIZE_BYTES,
      maxFileSizeLabel: MAX_FILE_SIZE_LABEL,
      chunkSizeBytes: CHUNK_SIZE_BYTES,
      storageBackend: isUploadThingConfigured ? 'uploadthing' : 'disk',
      isServerless: IS_VERCEL,
    });
  });

  app.get('/api/auth/me', async (req: Request, res: Response) => {
    const user = await resolveRequestUser(req);
    if (!user) {
      res.status(401).json({ user: null });
      return;
    }
    res.json({ user });
  });

  app.post('/api/auth/signup', async (req: Request, res: Response) => {
    if (!verifyMutationOrigin(req)) {
      res.status(403).json({ error: 'Invalid request origin.' });
      return;
    }

    try {
      const fullName = String(req.body?.fullName || '').trim();
      const email = String(req.body?.email || '').trim().toLowerCase();
      const password = String(req.body?.password || '');
      const confirmPassword = String(req.body?.confirmPassword || '');

      if (!fullName) {
        res.status(400).json({ error: 'Please enter your full name.' });
        return;
      }
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        res.status(400).json({ error: 'Please enter a valid email address.' });
        return;
      }
      if (password.length < 6) {
        res.status(400).json({ error: 'Password must be at least 6 characters.' });
        return;
      }
      if (password !== confirmPassword) {
        res.status(400).json({ error: 'Passwords do not match.' });
        return;
      }

      await syncAuthUsersVault();

      const existing = db
        .prepare('SELECT id FROM app_users WHERE email = ?')
        .get(email) as unknown as { id: string } | undefined;

      if (existing) {
        res.status(409).json({
          error: 'An account with this email already exists. Switch to Sign In to log in.',
        });
        return;
      }

      let userId: string = crypto.randomUUID();
      let emailConfirmationPending = false;

      if (supabaseAuthClient) {
        const { data, error } = await supabaseAuthClient.auth.signUp({
          email,
          password,
          options: {
            data: { display_name: fullName },
            emailRedirectTo: getPublicBaseUrl(req),
          },
        });

        if (error) {
          const msg = error.message || 'Unable to register account with Supabase.';
          if (/already registered|already exists/i.test(msg)) {
            res.status(409).json({
              error: 'An account with this email already exists. Switch to Sign In to log in.',
            });
            return;
          }
          if (/rate limit/i.test(msg)) {
            res.status(429).json({
              error:
                'Supabase free-tier email limit reached (only a few confirmation emails per hour). Wait a few minutes, or disable Confirm Email / add custom SMTP in Supabase Auth settings.',
            });
            return;
          }
          res.status(400).json({ error: msg });
          return;
        }

        if (data?.user) {
          if (Array.isArray(data.user.identities) && data.user.identities.length === 0) {
            res.status(409).json({
              error: 'An account with this email already exists. Switch to Sign In or reset your password.',
            });
            return;
          }
          userId = data.user.id;
          emailConfirmationPending = !data.session;
        }
      }

      const passwordHash = hashPassword(password);
      const createdAt = new Date().toISOString();

      try {
        db.prepare(
          `INSERT OR REPLACE INTO app_users (id, email, display_name, password_hash, created_at)
           VALUES (?, ?, ?, ?, ?)`
        ).run(userId, email, fullName, passwordHash, createdAt);
      } catch {
        // Best-effort local cache
      }

      if (!isSupabaseConfigured) {
        await saveAuthUsersVault();
      }

      const authedUser: AuthenticatedUser = {
        id: userId,
        email,
        displayName: fullName,
      };
      const sessionToken = createServerSession(authedUser);
      setSessionCookie(req, res, sessionToken);

      res.status(201).json({
        user: authedUser,
        token: sessionToken,
        emailConfirmationPending,
      });
    } catch (err) {
      console.error('Signup error:', err);
      res.status(500).json({ error: 'Unable to create account right now.' });
    }
  });

  app.post('/api/auth/login', async (req: Request, res: Response) => {
    if (!verifyMutationOrigin(req)) {
      res.status(403).json({ error: 'Invalid request origin.' });
      return;
    }

    try {
      const email = String(req.body?.email || '').trim().toLowerCase();
      const password = String(req.body?.password || '');

      if (!email || !password) {
        res.status(400).json({ error: 'Enter your email and password.' });
        return;
      }

      let matchedUser: AuthenticatedUser | null = null;
      let supabaseErrorMsg = '';
      let emailNotConfirmed = false;

      if (supabaseAuthClient) {
        const { data, error } = await supabaseAuthClient.auth.signInWithPassword({ email, password });
        if (data?.user) {
          const displayName =
            (data.user.user_metadata?.display_name as string | undefined)?.trim() ||
            (data.user.user_metadata?.full_name as string | undefined)?.trim() ||
            email.split('@')[0] ||
            'User';

          const newHash = hashPassword(password);
          try {
            db.prepare(
              `INSERT OR REPLACE INTO app_users (id, email, display_name, password_hash, created_at)
               VALUES (?, ?, ?, ?, ?)`
            ).run(data.user.id, email, displayName, newHash, new Date().toISOString());
          } catch {
            // Best-effort local cache
          }

          matchedUser = {
            id: data.user.id,
            email,
            displayName,
          };
        } else if (error) {
          supabaseErrorMsg = error.message || '';
          if (/email not confirmed/i.test(supabaseErrorMsg)) {
            emailNotConfirmed = true;
          }
        }
      }

      if (!matchedUser) {
        await syncAuthUsersVault();
        const localUser = db
          .prepare('SELECT * FROM app_users WHERE email = ?')
          .get(email) as unknown as DbUserRow | undefined;

        if (localUser && verifyPassword(password, localUser.password_hash)) {
          matchedUser = {
            id: localUser.id,
            email: localUser.email,
            displayName: localUser.display_name,
          };
        }
      }

      if (!matchedUser) {
        if (emailNotConfirmed) {
          res.status(403).json({
            error:
              'Your email has not been confirmed yet. Open the confirmation email from Supabase, or tap Resend Confirmation below.',
            code: 'EMAIL_NOT_CONFIRMED',
          });
          return;
        }
        if (supabaseErrorMsg && !/invalid login credentials/i.test(supabaseErrorMsg)) {
          res.status(401).json({ error: supabaseErrorMsg });
          return;
        }
        res.status(401).json({ error: 'Incorrect email or password.' });
        return;
      }

      const sessionToken = createServerSession(matchedUser);
      setSessionCookie(req, res, sessionToken);

      res.json({
        user: matchedUser,
        token: sessionToken,
      });
    } catch (err) {
      console.error('Login error:', err);
      res.status(500).json({ error: 'Unable to sign in right now.' });
    }
  });

  app.post('/api/auth/resend-confirmation', async (req: Request, res: Response) => {
    if (!verifyMutationOrigin(req)) {
      res.status(403).json({ error: 'Invalid request origin.' });
      return;
    }
    try {
      const email = String(req.body?.email || '').trim().toLowerCase();
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        res.status(400).json({ error: 'Enter a valid email address.' });
        return;
      }
      if (!supabaseAuthClient) {
        res.status(400).json({ error: 'Supabase credentials are not configured.' });
        return;
      }
      const { error } = await supabaseAuthClient.auth.resend({
        type: 'signup',
        email,
        options: { emailRedirectTo: getPublicBaseUrl(req) },
      });
      if (error) {
        res.status(400).json({ error: error.message });
        return;
      }
      res.json({ message: 'Confirmation email sent! Check your inbox and spam folder.' });
    } catch (err) {
      console.error('Resend confirmation error:', err);
      res.status(500).json({ error: 'Unable to resend confirmation email.' });
    }
  });

  // Real-time Forgot Password via Supabase Auth email recovery
  app.post('/api/auth/forgot-password', async (req: Request, res: Response) => {
    if (!verifyMutationOrigin(req)) {
      res.status(403).json({ error: 'Invalid request origin.' });
      return;
    }

    try {
      const email = String(req.body?.email || '').trim().toLowerCase();
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        res.status(400).json({ error: 'Enter a valid email address.' });
        return;
      }

      if (!supabaseAuthClient) {
        res.status(400).json({
          error: 'Password reset emails require Supabase credentials configured in Secrets.',
        });
        return;
      }

      const redirectTo = getPublicBaseUrl(req);
      const { error } = await supabaseAuthClient.auth.resetPasswordForEmail(email, {
        redirectTo,
      });

      if (error) {
        res.status(400).json({ error: error.message });
        return;
      }

      res.json({
        message: 'Reset link sent! Check your email inbox and click the link to set your new password.',
      });
    } catch (err) {
      console.error('Forgot password error:', err);
      res.status(500).json({ error: 'Unable to send password reset email.' });
    }
  });

  // Complete password recovery using Supabase recovery access_token from URL redirect
  app.post('/api/auth/reset-password-token', async (req: Request, res: Response) => {
    if (!verifyMutationOrigin(req)) {
      res.status(403).json({ error: 'Invalid request origin.' });
      return;
    }

    try {
      const accessToken = String(req.body?.accessToken || '').trim();
      const newPassword = String(req.body?.newPassword || '');
      const confirmPassword = String(req.body?.confirmPassword || '');

      if (!accessToken) {
        res.status(400).json({ error: 'Missing recovery token.' });
        return;
      }
      if (newPassword.length < 6) {
        res.status(400).json({ error: 'New password must be at least 6 characters.' });
        return;
      }
      if (newPassword !== confirmPassword) {
        res.status(400).json({ error: 'Passwords do not match.' });
        return;
      }

      if (!isSupabaseConfigured) {
        res.status(400).json({ error: 'Supabase is not configured.' });
        return;
      }

      const recoveryClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { headers: { Authorization: `Bearer ${accessToken}` } },
      });

      const { data: userRes, error: userErr } = await recoveryClient.auth.getUser(accessToken);
      if (userErr || !userRes?.user?.email) {
        res.status(401).json({ error: 'Recovery link is invalid or expired. Request a new one.' });
        return;
      }

      // Update Supabase user password using the recovery session
      await recoveryClient.auth.setSession({
        access_token: accessToken,
        refresh_token: String(req.body?.refreshToken || accessToken),
      }).catch(() => undefined);

      const { error: updateErr } = await recoveryClient.auth.updateUser({ password: newPassword });
      if (updateErr) {
        res.status(400).json({ error: updateErr.message });
        return;
      }

      const email = userRes.user.email.toLowerCase();
      const displayName =
        (userRes.user.user_metadata?.display_name as string | undefined)?.trim() ||
        email.split('@')[0] ||
        'User';
      const newHash = hashPassword(newPassword);

      const existing = db
        .prepare('SELECT id FROM app_users WHERE email = ?')
        .get(email) as unknown as { id: string } | undefined;

      const userId = existing?.id || userRes.user.id;
      if (existing) {
        db.prepare('UPDATE app_users SET password_hash = ? WHERE id = ?').run(newHash, existing.id);
      } else {
        db.prepare(
          `INSERT INTO app_users (id, email, display_name, password_hash, created_at)
           VALUES (?, ?, ?, ?, ?)`
        ).run(userId, email, displayName, newHash, new Date().toISOString());
      }

      const authedUser: AuthenticatedUser = { id: userId, email, displayName };
      const sessionToken = createServerSession(authedUser);
      setSessionCookie(req, res, sessionToken);

      res.json({
        user: authedUser,
        token: sessionToken,
      });
    } catch (err) {
      console.error('Reset password error:', err);
      res.status(500).json({ error: 'Failed to update password.' });
    }
  });

  // Change password while signed in (from Account tab)
  app.post('/api/auth/change-password', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      const userEmail = req.user!.email;
      const userDisplayName = req.user!.displayName;
      const currentPassword = String(req.body?.currentPassword || '');
      const newPassword = String(req.body?.newPassword || '');
      const confirmPassword = String(req.body?.confirmPassword || '');

      if (newPassword.length < 6) {
        res.status(400).json({ error: 'New password must be at least 6 characters.' });
        return;
      }
      if (newPassword !== confirmPassword) {
        res.status(400).json({ error: 'New passwords do not match.' });
        return;
      }

      const localUser = db
        .prepare('SELECT * FROM app_users WHERE id = ?')
        .get(userId) as unknown as DbUserRow | undefined;

      let verified = Boolean(localUser && verifyPassword(currentPassword, localUser.password_hash));

      if (supabaseAuthClient && userEmail) {
        const { data: signInData, error: signInError } =
          await supabaseAuthClient.auth.signInWithPassword({
            email: userEmail,
            password: currentPassword,
          });

        if (signInData?.session?.access_token) {
          verified = true;
          const scopedClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
            auth: { persistSession: false, autoRefreshToken: false },
            global: { headers: { Authorization: `Bearer ${signInData.session.access_token}` } },
          });
          await scopedClient.auth.setSession({
            access_token: signInData.session.access_token,
            refresh_token: signInData.session.refresh_token || signInData.session.access_token,
          }).catch(() => undefined);
          const { error: updateErr } = await scopedClient.auth.updateUser({
            password: newPassword,
          });
          if (updateErr) {
            res.status(400).json({ error: updateErr.message });
            return;
          }
        } else if (!verified) {
          if (signInError && !/invalid login credentials/i.test(signInError.message)) {
            res.status(401).json({ error: signInError.message });
            return;
          }
        }
      }

      if (!verified) {
        res.status(401).json({ error: 'Current password is incorrect.' });
        return;
      }

      const newHash = hashPassword(newPassword);
      db.prepare(
        `INSERT OR REPLACE INTO app_users (id, email, display_name, password_hash, created_at)
         VALUES (?, ?, ?, ?, COALESCE((SELECT created_at FROM app_users WHERE id = ?), ?))`
      ).run(
        userId,
        userEmail,
        userDisplayName,
        newHash,
        userId,
        new Date().toISOString()
      );

      if (!isSupabaseConfigured) {
        await saveAuthUsersVault();
      }

      res.json({ message: 'Password updated successfully.' });
    } catch (err) {
      console.error('Change password error:', err);
      res.status(500).json({ error: 'Unable to update password.' });
    }
  });

  app.post('/api/auth/logout', (req: Request, res: Response) => {
    const cookies = parseCookies(req.headers.cookie);
    const cookieToken = cookies[SESSION_COOKIE_NAME];
    if (cookieToken) {
      db.prepare('DELETE FROM app_sessions WHERE token_hash = ?').run(hashSessionToken(cookieToken));
    }
    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ')) {
      db.prepare('DELETE FROM app_sessions WHERE token_hash = ?').run(
        hashSessionToken(authHeader.slice(7).trim())
      );
    }
    clearSessionCookie(req, res);
    res.status(204).end();
  });

  app.get('/api/buckets', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      await syncUserUploadThingAssets(userId);
      const buckets = db
        .prepare('SELECT * FROM user_buckets WHERE user_id = ? ORDER BY created_at DESC')
        .all(userId) as unknown as DbBucketRow[];

      const enriched = buckets.map((bucket) => {
        const stats = db
          .prepare(
            `SELECT COUNT(*) AS fileCount, COALESCE(SUM(size_bytes), 0) AS totalBytes
             FROM user_files
             WHERE user_id = ? AND bucket_id = ? AND is_folder = 0`
          )
          .get(userId, bucket.id) as unknown as { fileCount: number; totalBytes: number };

        return {
          ...bucket,
          file_count: Number(stats?.fileCount || 0),
          total_bytes: Number(stats?.totalBytes || 0),
        };
      });

      res.json({ buckets: enriched });
    } catch (err) {
      console.error('List buckets error:', err);
      res.status(500).json({ error: 'Failed to load storage buckets.' });
    }
  });

  app.post('/api/buckets', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      await syncUserUploadThingAssets(userId);
      const rawName = String(req.body?.name || '').trim();
      if (!rawName || rawName.length < 2) {
        res.status(400).json({ error: 'Enter a storage name (at least 2 characters).' });
        return;
      }

      const name = rawName.slice(0, 60);
      let slug = sanitizeBucketSlug(name);

      const existingSlug = db
        .prepare('SELECT id FROM user_buckets WHERE user_id = ? AND slug = ?')
        .get(userId, slug);

      if (existingSlug) {
        slug = `${slug}-${crypto.randomBytes(2).toString('hex')}`;
      }

      const id = crypto.randomUUID();
      const createdAt = new Date().toISOString();

      db.prepare(
        'INSERT INTO user_buckets (id, user_id, name, slug, created_at) VALUES (?, ?, ?, ?, ?)'
      ).run(id, userId, name, slug, createdAt);
      clearUserTombstone(userId, 'bucket', id);

      await saveUserVaultManifest(userId);

      res.status(201).json({
        bucket: {
          id,
          user_id: userId,
          name,
          slug,
          created_at: createdAt,
          file_count: 0,
          total_bytes: 0,
        },
      });
    } catch (err) {
      console.error('Create bucket error:', err);
      res.status(500).json({ error: 'Failed to create storage bucket.' });
    }
  });

  app.delete('/api/buckets/:id', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      const bucketId = String(req.params.id || '');

      let bucket = db
        .prepare('SELECT * FROM user_buckets WHERE id = ? AND user_id = ?')
        .get(bucketId, userId) as unknown as DbBucketRow | undefined;

      if (!bucket) {
        await syncUserUploadThingAssets(userId, true);
        bucket = db
          .prepare('SELECT * FROM user_buckets WHERE id = ? AND user_id = ?')
          .get(bucketId, userId) as unknown as DbBucketRow | undefined;
      }

      if (!bucket) {
        res.status(404).json({ error: 'Storage bucket not found.' });
        return;
      }

      const bucketFiles = db
        .prepare(
          'SELECT storage_key, is_folder, storage_backend, ut_file_key FROM user_files WHERE user_id = ? AND bucket_id = ?'
        )
        .all(userId, bucketId) as unknown as Array<{
        storage_key: string;
        is_folder: number;
        storage_backend: string;
        ut_file_key: string;
      }>;

      const utKeysToDelete: string[] = [];
      for (const f of bucketFiles) {
        if (!f.is_folder) {
          if (f.storage_backend === 'uploadthing' && f.ut_file_key) {
            utKeysToDelete.push(f.ut_file_key);
            recordUserTombstone(userId, 'file', f.ut_file_key);
          } else {
            const diskPath = resolveSafeDiskPath(UPLOADS_DIR, ...f.storage_key.split('/'));
            await fs.promises.unlink(diskPath).catch(() => undefined);
          }
        }
      }
      if (utKeysToDelete.length > 0) {
        await deleteUploadThingFiles(utKeysToDelete);
      }

      const bucketDiskDir = resolveSafeDiskPath(UPLOADS_DIR, userId, bucket.slug);
      await fs.promises.rm(bucketDiskDir, { recursive: true, force: true }).catch(() => undefined);

      recordUserTombstone(userId, 'bucket', bucketId);
      db.prepare('DELETE FROM user_files WHERE user_id = ? AND bucket_id = ?').run(userId, bucketId);
      db.prepare('DELETE FROM user_buckets WHERE id = ? AND user_id = ?').run(bucketId, userId);

      await saveUserVaultManifest(userId);

      res.status(204).end();
    } catch (err) {
      console.error('Delete bucket error:', err);
      res.status(500).json({ error: 'Failed to delete storage bucket.' });
    }
  });

  app.get('/api/files', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      await syncUserUploadThingAssets(userId);
      const bucketId = String(req.query.bucketId || '').trim();
      const folderPath = sanitizeFolderPath(String(req.query.folder || ''));
      const search = String(req.query.search || '').trim();
      const allFiles = req.query.all === '1';

      let rows: DbFileRow[];
      if (allFiles) {
        if (search) {
          rows = db
            .prepare(
              `SELECT * FROM user_files
               WHERE user_id = ? AND is_folder = 0 AND lower(file_name) LIKE ?
               ORDER BY created_at DESC LIMIT 500`
            )
            .all(userId, `%${search.toLowerCase()}%`) as unknown as DbFileRow[];
        } else {
          rows = db
            .prepare(
              `SELECT * FROM user_files
               WHERE user_id = ? AND is_folder = 0
               ORDER BY created_at DESC LIMIT 500`
            )
            .all(userId) as unknown as DbFileRow[];
        }
      } else if (search) {
        rows = db
          .prepare(
            `SELECT * FROM user_files
             WHERE user_id = ? AND bucket_id = ? AND lower(file_name) LIKE ?
             ORDER BY is_folder DESC, created_at DESC`
          )
          .all(userId, bucketId, `%${search.toLowerCase()}%`) as unknown as DbFileRow[];
      } else {
        rows = db
          .prepare(
            `SELECT * FROM user_files
             WHERE user_id = ? AND bucket_id = ? AND folder_path = ?
             ORDER BY is_folder DESC, created_at DESC`
          )
          .all(userId, bucketId, folderPath) as unknown as DbFileRow[];
      }

      const stats = db
        .prepare(
          bucketId && !allFiles
            ? `SELECT COALESCE(SUM(size_bytes), 0) AS totalBytes, COUNT(*) AS totalFiles
               FROM user_files WHERE user_id = ? AND bucket_id = ? AND is_folder = 0`
            : `SELECT COALESCE(SUM(size_bytes), 0) AS totalBytes, COUNT(*) AS totalFiles
               FROM user_files WHERE user_id = ? AND is_folder = 0`
        )
        .get(...(bucketId && !allFiles ? [userId, bucketId] : [userId])) as unknown as {
        totalBytes: number;
        totalFiles: number;
      };

      res.json({
        files: rows.map((row) => serializeFileRow(req, row)),
        totalBytes: Number(stats?.totalBytes || 0),
        totalFiles: Number(stats?.totalFiles || 0),
        folderPath,
      });
    } catch (err) {
      console.error('List files error:', err);
      res.status(500).json({ error: 'Failed to load files.' });
    }
  });

  app.post('/api/folders', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      const bucketId = String(req.body?.bucketId || '').trim();
      const bucketNameHint = String(req.body?.bucketName || '').trim();
      const bucketSlugHint = String(req.body?.bucketSlug || '').trim();
      const rawName = String(req.body?.name || '');
      const folderName = sanitizeFileName(rawName).replace(/\//g, '');
      const parentFolder = sanitizeFolderPath(String(req.body?.folderPath || ''));

      let bucket = db
        .prepare('SELECT * FROM user_buckets WHERE id = ? AND user_id = ?')
        .get(bucketId, userId) as unknown as DbBucketRow | undefined;

      if (!bucket) {
        await syncUserUploadThingAssets(userId, true);
        bucket = db
          .prepare('SELECT * FROM user_buckets WHERE id = ? AND user_id = ?')
          .get(bucketId, userId) as unknown as DbBucketRow | undefined;
      }

      if (!bucket && (bucketNameHint || bucketSlugHint)) {
        const ensured = ensureUserBucketForRequest(userId, bucketId, bucketNameHint, bucketSlugHint);
        if (ensured) {
          bucket = db
            .prepare('SELECT * FROM user_buckets WHERE id = ? AND user_id = ?')
            .get(bucketId, userId) as unknown as DbBucketRow | undefined;
        }
      }

      if (!bucket) {
        res.status(404).json({ error: 'Storage bucket not found.' });
        return;
      }

      if (!folderName || folderName === '.' || folderName === '..') {
        res.status(400).json({ error: 'Please enter a valid folder name.' });
        return;
      }

      const existing = db
        .prepare(
          `SELECT id FROM user_files
           WHERE user_id = ? AND bucket_id = ? AND folder_path = ? AND file_name = ? AND is_folder = 1`
        )
        .get(userId, bucketId, parentFolder, folderName);

      if (existing) {
        res.status(409).json({ error: `Folder "${folderName}" already exists here.` });
        return;
      }

      const id = crypto.randomUUID();
      const folderKey = [userId, bucket.slug, parentFolder, folderName].filter(Boolean).join('/');
      const createdAt = new Date().toISOString();

      db.prepare(
        `INSERT INTO user_files
          (id, user_id, bucket_id, file_name, folder_path, storage_key, mime_type, size_bytes, is_folder, public_url, storage_backend, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'inode/directory', 0, 1, '', 'disk', ?)`
      ).run(id, userId, bucketId, folderName, parentFolder, folderKey, createdAt);

      await saveUserVaultManifest(userId);

      const created = db
        .prepare('SELECT * FROM user_files WHERE id = ?')
        .get(id) as unknown as DbFileRow;

      res.status(201).json({ folder: serializeFileRow(req, created) });
    } catch (err) {
      console.error('Create folder error:', err);
      res.status(500).json({ error: 'Failed to create folder.' });
    }
  });

  function resolveUniqueFileName(
    userId: string,
    bucketId: string,
    folderPath: string,
    rawName: string
  ): string {
    let safeName = sanitizeFileName(rawName);
    const existingRows = db
      .prepare(
        `SELECT file_name FROM user_files
         WHERE user_id = ? AND bucket_id = ? AND folder_path = ? AND is_folder = 0`
      )
      .all(userId, bucketId, folderPath) as unknown as Array<{ file_name: string }>;

    const existingSet = new Set(existingRows.map((r) => r.file_name));
    if (existingSet.has(safeName)) {
      const ext = path.extname(safeName);
      const stem = path.basename(safeName, ext);
      let counter = 2;
      while (existingSet.has(`${stem}_${counter}${ext}`)) {
        counter += 1;
      }
      safeName = `${stem}_${counter}${ext}`;
    }
    return safeName;
  }

  // Persist completed direct-to-CDN UploadThing uploads into SQLite
  app.post('/api/uploads/uploadthing/complete', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      if (!isUploadThingConfigured) {
        res.status(503).json({
          error:
            UPLOADTHING_CONFIG_ERROR || 'UploadThing storage is not configured on the server.',
        });
        return;
      }

      const userId = req.user!.id;
      const bucketId = String(req.body?.bucketId || '').trim();
      const bucketNameHint = String(req.body?.bucketName || '').trim();
      const bucketSlugHint = String(req.body?.bucketSlug || '').trim();
      const rawName = String(req.body?.fileName || '');
      const folderPath = sanitizeFolderPath(String(req.body?.folderPath || ''));
      const clientMime = String(req.body?.mimeType || '');
      const fileSize = Number(req.body?.fileSize ?? -1);
      const fileKey = String(req.body?.fileKey || '').trim();
      const rawUfsUrl = String(req.body?.ufsUrl || '').trim();

      const bucket = ensureUserBucketForRequest(
        userId,
        bucketId,
        bucketNameHint,
        bucketSlugHint
      );

      if (!bucket) {
        res.status(400).json({ error: 'Please create or select a storage bucket first.' });
        return;
      }

      if (!rawName || !Number.isFinite(fileSize) || fileSize < 0) {
        res.status(400).json({ error: 'Invalid file metadata.' });
        return;
      }

      if (fileSize > MAX_FILE_SIZE_BYTES) {
        res.status(413).json({
          error: `File exceeds the ${MAX_FILE_SIZE_LABEL} UploadThing upload limit.`,
        });
        return;
      }

      if (!fileKey || fileKey.length > 256 || /[\s/\\]/.test(fileKey)) {
        res.status(400).json({ error: 'Invalid UploadThing file key.' });
        return;
      }

      if (rawUfsUrl && !isTrustedUploadThingUrl(rawUfsUrl)) {
        res.status(400).json({ error: 'Invalid UploadThing CDN URL.' });
        return;
      }

      const resolvedCdnUrl = rawUfsUrl
        ? rawUfsUrl
        : UT_APP_ID
          ? `https://${UT_APP_ID}.ufs.sh/f/${encodeURIComponent(fileKey)}`
          : '';

      if (!isTrustedUploadThingUrl(resolvedCdnUrl)) {
        res.status(400).json({ error: 'Invalid UploadThing CDN URL.' });
        return;
      }

      // Idempotent completion: if client retried /complete after transient network drop, ensure placement & return existing record
      const existingByUtKey = db
        .prepare('SELECT * FROM user_files WHERE user_id = ? AND ut_file_key = ?')
        .get(userId, fileKey) as unknown as DbFileRow | undefined;

      if (existingByUtKey) {
        if (existingByUtKey.bucket_id !== bucketId || existingByUtKey.folder_path !== folderPath) {
          db.prepare(
            'UPDATE user_files SET bucket_id = ?, folder_path = ? WHERE id = ? AND user_id = ?'
          ).run(bucketId, folderPath, existingByUtKey.id, userId);
          await saveUserVaultManifest(userId);
          const refreshed = db
            .prepare('SELECT * FROM user_files WHERE id = ?')
            .get(existingByUtKey.id) as unknown as DbFileRow;
          res.status(200).json({ file: serializeFileRow(req, refreshed) });
          return;
        }
        res.status(200).json({ file: serializeFileRow(req, existingByUtKey) });
        return;
      }

      clearUserTombstone(userId, 'file', fileKey);
      clearUserTombstone(userId, 'bucket', bucketId);

      const safeName = resolveUniqueFileName(userId, bucketId, folderPath, rawName);
      const mimeType = inferMimeType(safeName, clientMime);
      const storageKey = [userId, bucket.slug, folderPath, safeName].filter(Boolean).join('/');
      const id = crypto.randomUUID();
      const createdAt = new Date().toISOString();

      db.prepare(
        `INSERT INTO user_files
          (id, user_id, bucket_id, file_name, folder_path, storage_key, mime_type, size_bytes, is_folder, public_url, storage_backend, ut_file_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'uploadthing', ?, ?)`
      ).run(
        id,
        userId,
        bucketId,
        safeName,
        folderPath,
        storageKey,
        mimeType,
        fileSize,
        resolvedCdnUrl,
        fileKey,
        createdAt
      );

      await saveUserVaultManifest(userId);

      const created = db
        .prepare('SELECT * FROM user_files WHERE id = ?')
        .get(id) as unknown as DbFileRow;

      res.status(201).json({ file: serializeFileRow(req, created) });
    } catch (err) {
      console.error('UploadThing complete error:', err);
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to save uploaded file.',
      });
    }
  });

  // Fast single-request direct upload to disk (local fallback when UploadThing is not configured)
  app.post('/api/uploads/direct', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      const bucketId = String(req.query.bucketId || '').trim();
      const rawName = String(req.query.fileName || '');
      const folderPath = sanitizeFolderPath(String(req.query.folderPath || ''));
      const clientMime = String(req.query.mimeType || '');

      const bucket = db
        .prepare('SELECT * FROM user_buckets WHERE id = ? AND user_id = ?')
        .get(bucketId, userId) as unknown as DbBucketRow | undefined;

      if (!bucket) {
        res.status(400).json({ error: 'Please create or select a storage bucket first.' });
        return;
      }
      if (!rawName) {
        res.status(400).json({ error: 'Missing file name.' });
        return;
      }

      const declaredLen = Number(req.headers['content-length'] || '0');
      if (declaredLen > MAX_CHUNK_PAYLOAD_BYTES) {
        res.status(413).json({ error: 'Direct upload exceeds single-request payload limit.' });
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > MAX_CHUNK_PAYLOAD_BYTES) {
          res.status(413).json({ error: 'Direct upload exceeds single-request payload limit.' });
          return;
        }
        chunks.push(buf);
      }

      const payloadBuffer = Buffer.concat(chunks, totalBytes);
      const safeName = resolveUniqueFileName(userId, bucketId, folderPath, rawName);
      const mimeType = inferMimeType(safeName, clientMime);
      const storageKey = [userId, bucket.slug, folderPath, safeName].filter(Boolean).join('/');
      const id = crypto.randomUUID();
      const createdAt = new Date().toISOString();

      const finalDiskPath = resolveSafeDiskPath(UPLOADS_DIR, ...storageKey.split('/'));
      await fs.promises.mkdir(path.dirname(finalDiskPath), { recursive: true });
      await fs.promises.writeFile(finalDiskPath, payloadBuffer);
      const publicUrl = buildPublicFileUrl(req, storageKey);

      db.prepare(
        `INSERT INTO user_files
          (id, user_id, bucket_id, file_name, folder_path, storage_key, mime_type, size_bytes, is_folder, public_url, storage_backend, ut_file_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'disk', '', ?)`
      ).run(
        id,
        userId,
        bucketId,
        safeName,
        folderPath,
        storageKey,
        mimeType,
        payloadBuffer.length,
        publicUrl,
        createdAt
      );

      const created = db
        .prepare('SELECT * FROM user_files WHERE id = ?')
        .get(id) as unknown as DbFileRow;

      res.status(201).json({ file: serializeFileRow(req, created) });
    } catch (err) {
      console.error('Direct upload error:', err);
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to upload file.',
      });
    }
  });

  // Initialize chunked upload to disk (fallback when UploadThing is not configured)
  app.post('/api/uploads/init', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      const bucketId = String(req.body?.bucketId || '').trim();
      const rawName = String(req.body?.fileName || '');
      const fileSize = Number(req.body?.fileSize ?? -1);
      const folderPath = sanitizeFolderPath(String(req.body?.folderPath || ''));
      const clientMime = String(req.body?.mimeType || '');

      const bucket = db
        .prepare('SELECT * FROM user_buckets WHERE id = ? AND user_id = ?')
        .get(bucketId, userId) as unknown as DbBucketRow | undefined;

      if (!bucket) {
        res.status(400).json({ error: 'Please create or select a storage bucket first.' });
        return;
      }

      if (!rawName || !Number.isFinite(fileSize) || fileSize < 0) {
        res.status(400).json({ error: 'Invalid file metadata.' });
        return;
      }

      if (fileSize > MAX_FILE_SIZE_BYTES) {
        res.status(413).json({
          error: `File exceeds the ${MAX_FILE_SIZE_LABEL} maximum upload limit.`,
        });
        return;
      }

      const safeName = resolveUniqueFileName(userId, bucketId, folderPath, rawName);
      const mimeType = inferMimeType(safeName, clientMime);
      const storageKey = [userId, bucket.slug, folderPath, safeName].filter(Boolean).join('/');
      const uploadId = crypto.randomUUID();
      const tempFilePath = resolveSafeDiskPath(TEMP_DIR, `${uploadId}.part`);

      // Pre-create sparse temp file of exact size so parallel chunk streams write at native disk speed
      const handle = await fs.promises.open(tempFilePath, 'w');
      try {
        if (fileSize > 0) {
          await handle.truncate(fileSize);
        }
      } finally {
        await handle.close();
      }

      const now = Date.now();
      activeUploads.set(uploadId, {
        uploadId,
        userId,
        bucketId: bucket.id,
        bucketSlug: bucket.slug,
        fileName: safeName,
        folderPath,
        storageKey,
        mimeType,
        fileSize,
        partBytes: new Map<number, number>(),
        tempFilePath,
        lastActivityAt: now,
      });

      db.prepare(
        `INSERT INTO upload_sessions
          (upload_id, user_id, bucket_id, bucket_slug, file_name, folder_path, storage_key, mime_type, file_size, temp_file_path, last_activity_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        uploadId,
        userId,
        bucket.id,
        bucket.slug,
        safeName,
        folderPath,
        storageKey,
        mimeType,
        fileSize,
        tempFilePath,
        now
      );

      res.status(201).json({
        uploadId,
        chunkSize: CHUNK_SIZE_BYTES,
        fileName: safeName,
        storageKey,
      });
    } catch (err) {
      console.error('Upload init error:', err);
      res.status(500).json({ error: 'Failed to initialize upload.' });
    }
  });

  function loadUploadSession(uploadId: string): UploadSession | undefined {
    const cached = activeUploads.get(uploadId);
    if (cached) return cached;

    const row = db
      .prepare('SELECT * FROM upload_sessions WHERE upload_id = ?')
      .get(uploadId) as
      | {
          upload_id: string;
          user_id: string;
          bucket_id: string;
          bucket_slug: string;
          file_name: string;
          folder_path: string;
          storage_key: string;
          mime_type: string;
          file_size: number;
          temp_file_path: string;
          last_activity_at: number;
        }
      | undefined;

    if (!row) return undefined;

    const parts = db
      .prepare('SELECT part_number, byte_count FROM upload_parts WHERE upload_id = ?')
      .all(uploadId) as Array<{ part_number: number; byte_count: number }>;

    const partBytes = new Map<number, number>();
    for (const p of parts) {
      partBytes.set(Number(p.part_number), Number(p.byte_count));
    }

    const hydrated: UploadSession = {
      uploadId: row.upload_id,
      userId: row.user_id,
      bucketId: row.bucket_id,
      bucketSlug: row.bucket_slug,
      fileName: row.file_name,
      folderPath: row.folder_path,
      storageKey: row.storage_key,
      mimeType: row.mime_type,
      fileSize: Number(row.file_size),
      partBytes,
      tempFilePath: row.temp_file_path,
      lastActivityAt: Number(row.last_activity_at),
    };
    activeUploads.set(uploadId, hydrated);
    return hydrated;
  }

  // High-speed native WriteStream chunk receiver (supports parallel chunk writes)
  app.put('/api/uploads/:uploadId/chunk', requireAuth, async (req: AuthedRequest, res: Response) => {
    const uploadId = String(req.params.uploadId || '');
    const session = loadUploadSession(uploadId);

    if (!session) {
      res.status(404).json({ error: 'Upload session not found or expired.' });
      return;
    }

    if (session.userId !== req.user!.id) {
      res.status(403).json({ error: 'Forbidden.' });
      return;
    }

    const partNumber = Number(req.headers['x-part-number'] || '1');
    const offset = Number(req.headers['x-chunk-offset'] || '0');

    if (!Number.isInteger(partNumber) || partNumber < 1 || !Number.isInteger(offset) || offset < 0) {
      res.status(400).json({ error: 'Invalid chunk headers.' });
      return;
    }

    try {
      session.lastActivityAt = Date.now();
      let chunkTotal = 0;

      const limiter = new Transform({
        transform(chunk, _encoding, callback) {
          const len = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
          if (chunkTotal + len > MAX_CHUNK_PAYLOAD_BYTES) {
            callback(new Error('Chunk exceeds maximum payload limit'));
            return;
          }
          if (offset + chunkTotal + len > session.fileSize) {
            callback(new Error('Chunk exceeds declared file size'));
            return;
          }
          chunkTotal += len;
          callback(null, chunk);
        },
      });

      const writeStream = fs.createWriteStream(session.tempFilePath, {
        flags: 'r+',
        start: offset,
        highWaterMark: 256 * 1024,
      });

      await pipeline(req, limiter, writeStream);

      session.partBytes.set(partNumber, chunkTotal);
      db.prepare(
        `INSERT INTO upload_parts (upload_id, part_number, byte_count)
         VALUES (?, ?, ?)
         ON CONFLICT(upload_id, part_number) DO UPDATE SET byte_count = excluded.byte_count`
      ).run(uploadId, partNumber, chunkTotal);
      db.prepare('UPDATE upload_sessions SET last_activity_at = ? WHERE upload_id = ?').run(
        session.lastActivityAt,
        uploadId
      );

      let totalReceived = 0;
      for (const bytes of session.partBytes.values()) {
        totalReceived += bytes;
      }

      res.json({ receivedBytes: totalReceived, partNumber });
    } catch (err) {
      console.error('Chunk stream error:', err);
      res.status(500).json({ error: 'Failed while streaming upload chunk.' });
    }
  });

  app.post('/api/uploads/:uploadId/complete', requireAuth, async (req: AuthedRequest, res: Response) => {
    const uploadId = String(req.params.uploadId || '');
    const session = loadUploadSession(uploadId);

    if (!session) {
      res.status(404).json({ error: 'Upload session not found.' });
      return;
    }

    if (session.userId !== req.user!.id) {
      res.status(403).json({ error: 'Forbidden.' });
      return;
    }

    try {
      const partRows = db
        .prepare('SELECT part_number, byte_count FROM upload_parts WHERE upload_id = ?')
        .all(uploadId) as Array<{ part_number: number; byte_count: number }>;

      let totalReceived = 0;
      if (partRows.length > 0) {
        for (const p of partRows) {
          totalReceived += Number(p.byte_count);
        }
      } else {
        for (const bytes of session.partBytes.values()) {
          totalReceived += bytes;
        }
      }

      if (session.fileSize > 0 && totalReceived < session.fileSize) {
        res.status(400).json({
          error: `Incomplete upload: received ${totalReceived} of ${session.fileSize} bytes.`,
        });
        return;
      }

      const id = crypto.randomUUID();
      const createdAt = new Date().toISOString();
      const finalDiskPath = resolveSafeDiskPath(UPLOADS_DIR, ...session.storageKey.split('/'));
      await fs.promises.mkdir(path.dirname(finalDiskPath), { recursive: true });
      try {
        await fs.promises.rename(session.tempFilePath, finalDiskPath);
      } catch {
        await fs.promises.copyFile(session.tempFilePath, finalDiskPath);
        await fs.promises.unlink(session.tempFilePath).catch(() => undefined);
      }
      const publicUrl = buildPublicFileUrl(req, session.storageKey);

      db.prepare(
        `INSERT INTO user_files
          (id, user_id, bucket_id, file_name, folder_path, storage_key, mime_type, size_bytes, is_folder, public_url, storage_backend, ut_file_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'disk', '', ?)`
      ).run(
        id,
        session.userId,
        session.bucketId,
        session.fileName,
        session.folderPath,
        session.storageKey,
        session.mimeType,
        session.fileSize,
        publicUrl,
        createdAt
      );

      activeUploads.delete(uploadId);
      db.prepare('DELETE FROM upload_parts WHERE upload_id = ?').run(uploadId);
      db.prepare('DELETE FROM upload_sessions WHERE upload_id = ?').run(uploadId);

      const created = db
        .prepare('SELECT * FROM user_files WHERE id = ?')
        .get(id) as unknown as DbFileRow;

      res.status(201).json({ file: serializeFileRow(req, created) });
    } catch (err) {
      console.error('Upload complete error:', err);
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to finalize uploaded file.',
      });
    }
  });

  app.delete('/api/uploads/:uploadId', requireAuth, async (req: AuthedRequest, res: Response) => {
    const uploadId = String(req.params.uploadId || '');
    const session = loadUploadSession(uploadId);

    if (!session) {
      res.status(204).end();
      return;
    }

    if (session.userId !== req.user!.id) {
      res.status(403).json({ error: 'Forbidden.' });
      return;
    }

    activeUploads.delete(uploadId);
    db.prepare('DELETE FROM upload_parts WHERE upload_id = ?').run(uploadId);
    db.prepare('DELETE FROM upload_sessions WHERE upload_id = ?').run(uploadId);
    await fs.promises.unlink(session.tempFilePath).catch(() => undefined);
    res.status(204).end();
  });

  app.delete('/api/files/:id', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      const fileId = String(req.params.id || '');

      let target = db
        .prepare('SELECT * FROM user_files WHERE id = ? AND user_id = ?')
        .get(fileId, userId) as unknown as DbFileRow | undefined;

      if (!target) {
        await syncUserUploadThingAssets(userId, true);
        target = db
          .prepare('SELECT * FROM user_files WHERE id = ? AND user_id = ?')
          .get(fileId, userId) as unknown as DbFileRow | undefined;
      }

      if (!target) {
        res.status(404).json({ error: 'File not found.' });
        return;
      }

      if (target.is_folder) {
        const folderFullPath = target.folder_path
          ? `${target.folder_path}/${target.file_name}`
          : target.file_name;

        const children = db
          .prepare(
            `SELECT * FROM user_files
             WHERE user_id = ? AND bucket_id = ? AND (folder_path = ? OR folder_path LIKE ?)`
          )
          .all(userId, target.bucket_id, folderFullPath, `${folderFullPath}/%`) as unknown as DbFileRow[];

        const utKeysToDelete: string[] = [];
        for (const child of children) {
          if (!child.is_folder) {
            if (child.storage_backend === 'uploadthing' && child.ut_file_key) {
              utKeysToDelete.push(child.ut_file_key);
              recordUserTombstone(userId, 'file', child.ut_file_key);
            } else {
              const childDisk = resolveSafeDiskPath(UPLOADS_DIR, ...child.storage_key.split('/'));
              await fs.promises.unlink(childDisk).catch(() => undefined);
            }
          }
          db.prepare('DELETE FROM user_files WHERE id = ? AND user_id = ?').run(child.id, userId);
        }
        if (utKeysToDelete.length > 0) {
          await deleteUploadThingFiles(utKeysToDelete);
        }

        const diskFolder = resolveSafeDiskPath(UPLOADS_DIR, ...target.storage_key.split('/'));
        await fs.promises.rm(diskFolder, { recursive: true, force: true }).catch(() => undefined);
      } else {
        if (target.storage_backend === 'uploadthing' && target.ut_file_key) {
          recordUserTombstone(userId, 'file', target.ut_file_key);
          await deleteUploadThingFiles(target.ut_file_key);
        } else {
          const fileDisk = resolveSafeDiskPath(UPLOADS_DIR, ...target.storage_key.split('/'));
          await fs.promises.unlink(fileDisk).catch(() => undefined);
        }
      }

      db.prepare('DELETE FROM user_files WHERE id = ? AND user_id = ?').run(fileId, userId);
      await saveUserVaultManifest(userId);
      res.status(204).end();
    } catch (err) {
      console.error('Delete file error:', err);
      res.status(500).json({ error: 'Failed to delete item.' });
    }
  });

  // Server-side live URL verification for UploadThing CDN or local disk assets
  app.get('/api/files/:id/verify', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      const fileId = String(req.params.id || '');
      const target = db
        .prepare('SELECT * FROM user_files WHERE id = ? AND user_id = ?')
        .get(fileId, userId) as unknown as DbFileRow | undefined;

      if (!target || target.is_folder) {
        res.status(404).json({ live: false, status: 404 });
        return;
      }

      const serialized = serializeFileRow(req, target);
      if (target.storage_backend === 'uploadthing' && isTrustedUploadThingUrl(serialized.public_url)) {
        let checkStatus = 0;
        let isLive = false;

        try {
          const checkRes = await fetch(serialized.public_url, {
            method: 'HEAD',
            redirect: 'follow',
          });
          checkStatus = checkRes.status;
          isLive = checkRes.ok;

          if (!isLive && (checkRes.status === 405 || checkRes.status === 403)) {
            const rangeRes = await fetch(serialized.public_url, {
              method: 'GET',
              headers: { Range: 'bytes=0-0' },
              redirect: 'follow',
            });
            checkStatus = rangeRes.status;
            isLive = rangeRes.ok || rangeRes.status === 206;
            await rangeRes.body?.cancel().catch(() => undefined);
          }
        } catch {
          // Fall back to UploadThing SDK check below
        }

        if (isLive) {
          res.json({ live: true, status: checkStatus || 200 });
          return;
        }

        if (target.ut_file_key && utapi) {
          const urls = await utapi.getFileUrls(target.ut_file_key).catch(() => ({ data: [] }));
          if (urls.data.some((d) => d.key === target.ut_file_key && Boolean(d.url))) {
            res.json({ live: true, status: 200 });
            return;
          }
        }

        res.json({ live: false, status: checkStatus });
        return;
      }

      const diskPath = resolveSafeDiskPath(UPLOADS_DIR, ...target.storage_key.split('/'));
      const exists = await fs.promises
        .stat(diskPath)
        .then((s) => s.isFile())
        .catch(() => false);
      res.json({ live: exists, status: exists ? 200 : 404 });
    } catch {
      res.json({ live: false, status: 0 });
    }
  });

  // Public CORS-enabled direct asset endpoint (continues working 24/7 even when logged out)
  app.options('/files/*', (_req: Request, res: Response) => {
    setPublicCorsHeaders(res);
    res.status(204).end();
  });

  app.get('/files/*', async (req: Request, res: Response) => {
    setPublicCorsHeaders(res);

    try {
      const rawPathname = req.url.split('?')[0] || '';
      const rawRelative = rawPathname.startsWith('/files/')
        ? rawPathname.slice('/files/'.length)
        : String(req.params[0] || '');

      const segments = rawRelative
        .split('/')
        .filter((seg) => seg.length > 0)
        .map((seg) => {
          try {
            return decodeURIComponent(seg);
          } catch {
            return seg;
          }
        });

      const hasUnsafeSegment = segments.some(
        (seg) =>
          seg === '.' ||
          seg === '..' ||
          seg.includes('/') ||
          seg.includes('\\') ||
          seg.includes('\0')
      );

      if (hasUnsafeSegment || segments.length < 2) {
        res.status(404).json({ error: 'File not found.' });
        return;
      }

      const fileName = segments[segments.length - 1];
      const mimeType = inferMimeType(fileName);
      const diskPath = resolveSafeDiskPath(UPLOADS_DIR, ...segments);

      let stats: fs.Stats;
      try {
        stats = await fs.promises.stat(diskPath);
      } catch {
        res.status(404).json({ error: 'File not found.' });
        return;
      }

      if (!stats.isFile()) {
        res.status(404).json({ error: 'Not a file.' });
        return;
      }

      const fileSize = stats.size;
      const etag = `"${fileSize}-${Math.floor(stats.mtimeMs)}"`;
      res.setHeader('Content-Type', mimeType);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');

      if (req.headers['if-none-match'] === etag) {
        res.status(304).end();
        return;
      }

      const rangeHeader = req.headers.range;
      if (rangeHeader && fileSize > 0) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
        if (!match) {
          res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
          return;
        }
        const start = match[1] ? Number(match[1]) : 0;
        const end = match[2] ? Math.min(Number(match[2]), fileSize - 1) : fileSize - 1;

        if (start >= fileSize || end < start) {
          res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
          return;
        }

        const contentLength = end - start + 1;
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
        res.setHeader('Content-Length', String(contentLength));

        if (req.method === 'HEAD') {
          res.end();
          return;
        }

        const rangeStream = fs.createReadStream(diskPath, { start, end, highWaterMark: 1024 * 1024 });
        rangeStream.on('error', () => {
          if (!res.headersSent) res.status(500).end();
          else res.destroy();
        });
        rangeStream.pipe(res);
        return;
      }

      res.setHeader('Content-Length', String(fileSize));
      if (req.method === 'HEAD') {
        res.end();
        return;
      }

      const fullStream = fs.createReadStream(diskPath, { highWaterMark: 1024 * 1024 });
      fullStream.on('error', () => {
        if (!res.headersSent) res.status(500).end();
        else res.destroy();
      });
      fullStream.pipe(res);
    } catch (err) {
      console.error('Serve public file error:', err);
      res.status(404).json({ error: 'File unavailable.' });
    }
  });

  if (!IS_VERCEL) {
    if (process.env.NODE_ENV !== 'production') {
      const vitePkg = 'vite';
      const { createServer: createViteServer } = await import(/* @vite-ignore */ vitePkg);
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    } else {
      const distDir = path.resolve(process.cwd(), 'dist');
      app.use(express.static(distDir));
      app.get('*', (_req: Request, res: Response) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  return app;
}

if (!IS_VERCEL) {
  createApp()
    .then((app) => {
      const server = http.createServer(app);
      server.requestTimeout = 0;
      server.headersTimeout = 60_000;
      server.keepAliveTimeout = 65_000;

      server.listen(PORT, '0.0.0.0', () => {
        console.log(`AssetVault Storage listening on http://0.0.0.0:${PORT}`);
      });
    })
    .catch((err) => {
      console.error('Failed to start server:', err);
      process.exit(1);
    });
}

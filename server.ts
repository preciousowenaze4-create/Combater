import 'dotenv/config';
import express from 'express';
import type { Express, Request, Response, NextFunction } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { createClient } from '@supabase/supabase-js';

const PORT = Number(process.env.PORT || 3000);
const IS_VERCEL = Boolean(process.env.VERCEL);
const CHUNK_SIZE_BYTES = IS_VERCEL ? Math.floor(3.5 * 1024 * 1024) : 8 * 1024 * 1024;
const MAX_CHUNK_PAYLOAD_BYTES = IS_VERCEL ? 4.4 * 1024 * 1024 : 16 * 1024 * 1024;
const SESSION_COOKIE_NAME = 'av_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const GITHUB_RELEASE_TAG = 'V1.0';

function stripQuotesAndSpace(val: string): string {
  return val.trim().replace(/^['"]+|['"]+$/g, '').trim();
}

function resolveGitHubCredentials(): { token: string; owner: string; repo: string } {
  const token = stripQuotesAndSpace(process.env.GITHUB_TOKEN || '');
  let owner = stripQuotesAndSpace(process.env.GITHUB_OWNER || '');
  let repo = stripQuotesAndSpace(process.env.GITHUB_REPO || '');

  const parseGitHubPath = (raw: string): string[] => {
    const cleaned = raw
      .replace(/^https?:\/\/(www\.)?github\.com\//i, '')
      .replace(/^github\.com\//i, '')
      .replace(/\.git$/i, '')
      .replace(/^\/+|\/+$/g, '');
    return cleaned.split('/').filter(Boolean);
  };

  if (owner.includes('/') || owner.includes('github.com')) {
    const parts = parseGitHubPath(owner);
    if (parts.length >= 1) owner = parts[0];
    if (!repo && parts.length >= 2) repo = parts[1];
  }

  if (repo.includes('/') || repo.includes('github.com')) {
    const parts = parseGitHubPath(repo);
    if (parts.length >= 2) {
      if (!owner) owner = parts[0];
      repo = parts[1];
    } else if (parts.length === 1) {
      repo = parts[0];
    }
  }

  return { token, owner, repo };
}

const {
  token: GITHUB_TOKEN,
  owner: GITHUB_OWNER,
  repo: GITHUB_REPO,
} = resolveGitHubCredentials();
const isGitHubConfigured = Boolean(GITHUB_TOKEN && GITHUB_OWNER && GITHUB_REPO);
const MAX_FILE_SIZE_BYTES = isGitHubConfigured
  ? 2 * 1024 * 1024 * 1024 // 2 GiB GitHub Release asset limit
  : 6 * 1024 * 1024 * 1024; // 6 GB local disk limit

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
    github_asset_id TEXT NOT NULL DEFAULT '',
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
`);

try {
  db.exec(`ALTER TABLE user_files ADD COLUMN bucket_id TEXT NOT NULL DEFAULT ''`);
} catch {
  // Column already exists
}
try {
  db.exec(`ALTER TABLE user_files ADD COLUMN github_asset_id TEXT NOT NULL DEFAULT ''`);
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
  github_asset_id: string;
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

function serializeFileRow(req: Request, row: DbFileRow) {
  const isFolder = Boolean(row.is_folder);
  const hasExternalUrl =
    row.storage_backend === 'github' ||
    row.public_url.startsWith('https://github.com/') ||
    row.public_url.startsWith('https://objects.githubusercontent.com/');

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
      : hasExternalUrl && row.public_url
        ? row.public_url
        : buildPublicFileUrl(req, row.storage_key),
    storage_backend: row.storage_backend === 'github' ? ('github' as const) : ('disk' as const),
    created_at: row.created_at,
  };
}

interface GitHubReleaseInfo {
  id: number;
  uploadBaseUrl: string;
}

interface GitHubReleaseApiPayload {
  id: number;
  upload_url?: string;
}

interface GitHubAssetApiPayload {
  id: number;
  name: string;
  size: number;
  content_type?: string;
  browser_download_url?: string;
  created_at?: string;
}

let cachedReleaseInfo: GitHubReleaseInfo | null = null;
let releaseInitPromise: Promise<GitHubReleaseInfo> | null = null;
const syncedGitHubUsers = new Set<string>();

function getGitHubApiHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${GITHUB_TOKEN}`,
    'User-Agent': 'AssetVault-Storage',
    'X-GitHub-Api-Version': '2022-11-28',
    ...extra,
  };
}

function getUserGitHubTagPrefix(userId: string): string {
  const userHash = crypto.createHash('sha256').update(userId).digest('hex').slice(0, 8);
  return `av_${userHash}_`;
}

function buildGitHubAssetName(userId: string, originalSafeName: string): string {
  const rawExt = path.extname(originalSafeName);
  const ext = rawExt.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 24);
  const stemRaw = path.basename(originalSafeName, rawExt);
  const cleanStem =
    stemRaw
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 64) || 'asset';
  const rand = crypto.randomBytes(4).toString('hex');
  return `${getUserGitHubTagPrefix(userId)}${rand}_${cleanStem}${ext}`;
}

function extractOriginalNameFromAsset(assetName: string, prefix: string): string {
  if (!assetName.startsWith(prefix)) return assetName;
  const remainder = assetName.slice(prefix.length);
  const sepIdx = remainder.indexOf('_');
  if (sepIdx > 0 && sepIdx < remainder.length - 1) {
    return remainder.slice(sepIdx + 1);
  }
  return remainder || assetName;
}

function formatGitHubError(status: number, bodyText: string, fallback: string): string {
  try {
    const parsed = JSON.parse(bodyText) as { message?: string; errors?: Array<{ code?: string }> };
    if (status === 401 || status === 403) {
      return 'GitHub credentials were rejected or lack Contents/Releases write permission on the target repository.';
    }
    if (status === 404) {
      return `GitHub repository "${GITHUB_OWNER}/${GITHUB_REPO}" was not found or token lacks access.`;
    }
    if (parsed?.message) {
      return `GitHub API (${status}): ${parsed.message}`;
    }
  } catch {
    // Ignore non-JSON error body
  }
  return `${fallback} (HTTP ${status})`;
}

async function fetchOrCreateGitHubRelease(): Promise<GitHubReleaseInfo> {
  if (!isGitHubConfigured) {
    throw new Error('GitHub storage credentials are not configured on the server.');
  }

  const owner = encodeURIComponent(GITHUB_OWNER);
  const repo = encodeURIComponent(GITHUB_REPO);
  const tag = encodeURIComponent(GITHUB_RELEASE_TAG);

  const parseReleasePayload = (payload: GitHubReleaseApiPayload): GitHubReleaseInfo => {
    const strippedUploadUrl = (payload.upload_url || '').replace(/\{[^}]*\}/g, '');
    return {
      id: payload.id,
      uploadBaseUrl:
        strippedUploadUrl || `https://uploads.github.com/repos/${owner}/${repo}/releases/${payload.id}/assets`,
    };
  };

  const getUrl = `https://api.github.com/repos/${owner}/${repo}/releases/tags/${tag}`;
  const getRes = await fetch(getUrl, { headers: getGitHubApiHeaders() });

  if (getRes.ok) {
    const payload = (await getRes.json()) as GitHubReleaseApiPayload;
    return parseReleasePayload(payload);
  }

  if (getRes.status !== 404) {
    const errText = await getRes.text().catch(() => '');
    throw new Error(formatGitHubError(getRes.status, errText, 'Unable to read GitHub Release'));
  }

  const createRelease = async () =>
    fetch(`https://api.github.com/repos/${owner}/${repo}/releases`, {
      method: 'POST',
      headers: getGitHubApiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        tag_name: GITHUB_RELEASE_TAG,
        name: GITHUB_RELEASE_TAG,
        body: 'AssetVault hosted release assets',
        draft: false,
        prerelease: false,
      }),
    });

  let createRes = await createRelease();
  if (createRes.ok) {
    const payload = (await createRes.json()) as GitHubReleaseApiPayload;
    return parseReleasePayload(payload);
  }

  // Handle race condition or brand-new empty repository (0 commits -> 422)
  if (createRes.status === 422) {
    const retryGet = await fetch(getUrl, { headers: getGitHubApiHeaders() });
    if (retryGet.ok) {
      const payload = (await retryGet.json()) as GitHubReleaseApiPayload;
      return parseReleasePayload(payload);
    }

    const branchesRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/branches`, {
      headers: getGitHubApiHeaders(),
    });
    if (branchesRes.ok) {
      const branches = (await branchesRes.json()) as unknown[];
      if (Array.isArray(branches) && branches.length === 0) {
        const initRes = await fetch(
          `https://api.github.com/repos/${owner}/${repo}/contents/README.md`,
          {
            method: 'PUT',
            headers: getGitHubApiHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
              message: 'Initialize AssetVault release repository',
              content: Buffer.from('# AssetVault Storage\nHosted release assets.\n', 'utf8').toString(
                'base64'
              ),
            }),
          }
        );
        if (initRes.ok) {
          createRes = await createRelease();
          if (createRes.ok) {
            const payload = (await createRes.json()) as GitHubReleaseApiPayload;
            return parseReleasePayload(payload);
          }
        }
      }
    }
  }

  const createErrText = await createRes.text().catch(() => '');
  throw new Error(
    formatGitHubError(createRes.status, createErrText, `Unable to create GitHub Release ${GITHUB_RELEASE_TAG}`)
  );
}

async function ensureGitHubRelease(forceRefresh = false): Promise<GitHubReleaseInfo> {
  if (!forceRefresh && cachedReleaseInfo) {
    return cachedReleaseInfo;
  }
  if (!forceRefresh && releaseInitPromise) {
    return releaseInitPromise;
  }
  releaseInitPromise = fetchOrCreateGitHubRelease()
    .then((info) => {
      cachedReleaseInfo = info;
      return info;
    })
    .finally(() => {
      releaseInitPromise = null;
    });
  return releaseInitPromise;
}

async function uploadToGitHubRelease(params: {
  userId: string;
  fileName: string;
  mimeType: string;
  contentLength: number;
  createBody: () => Buffer | ReadableStream<Uint8Array>;
}): Promise<{ assetId: string; assetName: string; browserDownloadUrl: string }> {
  if (params.contentLength <= 0) {
    throw new Error('GitHub Releases requires non-empty files (at least 1 byte).');
  }

  const assetName = buildGitHubAssetName(params.userId, params.fileName);
  const owner = encodeURIComponent(GITHUB_OWNER);
  const repo = encodeURIComponent(GITHUB_REPO);
  const tag = encodeURIComponent(GITHUB_RELEASE_TAG);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const release = await ensureGitHubRelease(attempt > 0);
    const uploadUrl = `${release.uploadBaseUrl}?name=${encodeURIComponent(assetName)}`;
    const body = params.createBody();
    const requestInit: RequestInit & { duplex?: 'half' } = {
      method: 'POST',
      headers: getGitHubApiHeaders({
        'Content-Type': params.mimeType || 'application/octet-stream',
        'Content-Length': String(params.contentLength),
      }),
      body: body as BodyInit,
      duplex: 'half',
    };

    const uploadRes = await fetch(uploadUrl, requestInit);
    if (uploadRes.ok) {
      const data = (await uploadRes.json()) as GitHubAssetApiPayload;
      const resolvedName = data.name || assetName;
      const browserDownloadUrl =
        data.browser_download_url ||
        `https://github.com/${owner}/${repo}/releases/download/${tag}/${encodeURIComponent(resolvedName)}`;
      return {
        assetId: String(data.id),
        assetName: resolvedName,
        browserDownloadUrl,
      };
    }

    if (uploadRes.status === 404 && attempt === 0) {
      cachedReleaseInfo = null;
      continue;
    }

    const errText = await uploadRes.text().catch(() => '');
    throw new Error(
      formatGitHubError(uploadRes.status, errText, 'Failed to upload asset to GitHub Release')
    );
  }

  throw new Error('Failed to upload asset to GitHub Release.');
}

async function deleteGitHubAsset(assetId: string): Promise<void> {
  if (!isGitHubConfigured || !assetId) return;
  const owner = encodeURIComponent(GITHUB_OWNER);
  const repo = encodeURIComponent(GITHUB_REPO);
  try {
    await fetch(
      `https://api.github.com/repos/${owner}/${repo}/releases/assets/${encodeURIComponent(assetId)}`,
      {
        method: 'DELETE',
        headers: getGitHubApiHeaders(),
      }
    );
  } catch {
    // Best-effort remote cleanup
  }
}

async function syncUserGitHubAssetsIfEmpty(userId: string): Promise<void> {
  if (!isGitHubConfigured || syncedGitHubUsers.has(userId)) return;
  syncedGitHubUsers.add(userId);

  try {
    const existingCountRow = db
      .prepare('SELECT COUNT(*) AS cnt FROM user_files WHERE user_id = ?')
      .get(userId) as unknown as { cnt: number } | undefined;

    if (Number(existingCountRow?.cnt || 0) > 0) {
      return;
    }

    const release = await ensureGitHubRelease();
    const owner = encodeURIComponent(GITHUB_OWNER);
    const repo = encodeURIComponent(GITHUB_REPO);
    const prefix = getUserGitHubTagPrefix(userId);

    const assetsRes = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/releases/${release.id}/assets?per_page=100`,
      { headers: getGitHubApiHeaders() }
    );
    if (!assetsRes.ok) return;

    const assets = (await assetsRes.json()) as GitHubAssetApiPayload[];
    if (!Array.isArray(assets)) return;

    const userAssets = assets.filter(
      (a) => a && typeof a.name === 'string' && a.name.startsWith(prefix) && a.browser_download_url
    );
    if (userAssets.length === 0) return;

    let bucket = db
      .prepare('SELECT * FROM user_buckets WHERE user_id = ? ORDER BY created_at ASC LIMIT 1')
      .get(userId) as unknown as DbBucketRow | undefined;

    if (!bucket) {
      const bucketId = crypto.randomUUID();
      const createdAt = new Date().toISOString();
      db.prepare(
        'INSERT INTO user_buckets (id, user_id, name, slug, created_at) VALUES (?, ?, ?, ?, ?)'
      ).run(bucketId, userId, 'GitHub Releases', 'github-releases', createdAt);
      bucket = {
        id: bucketId,
        user_id: userId,
        name: 'GitHub Releases',
        slug: 'github-releases',
        created_at: createdAt,
      };
    }

    const insertStmt = db.prepare(
      `INSERT INTO user_files
        (id, user_id, bucket_id, file_name, folder_path, storage_key, mime_type, size_bytes, is_folder, public_url, storage_backend, github_asset_id, created_at)
       VALUES (?, ?, ?, ?, '', ?, ?, ?, 0, ?, 'github', ?, ?)`
    );

    for (const asset of userAssets) {
      const displayName = extractOriginalNameFromAsset(asset.name, prefix);
      const storageKey = [userId, bucket.slug, asset.name].join('/');
      insertStmt.run(
        crypto.randomUUID(),
        userId,
        bucket.id,
        displayName,
        storageKey,
        inferMimeType(displayName, asset.content_type),
        Number(asset.size || 0),
        asset.browser_download_url || '',
        String(asset.id),
        asset.created_at || new Date().toISOString()
      );
    }
  } catch {
    // Non-fatal cold-start sync
  }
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

export async function createApp(): Promise<Express> {
  const app = express();
  app.set('trust proxy', true);

  app.use('/api', (req, res, next) => {
    if (
      req.path === '/uploads/direct' ||
      (req.path.startsWith('/uploads/') && req.path.endsWith('/chunk'))
    ) {
      return next();
    }
    express.json({ limit: '1mb' })(req, res, next);
  });

  app.get('/api/config', (_req: Request, res: Response) => {
    res.json({
      supabaseConfigured: isSupabaseConfigured,
      githubConfigured: isGitHubConfigured,
      githubReleaseTag: GITHUB_RELEASE_TAG,
      maxFileSizeBytes: MAX_FILE_SIZE_BYTES,
      chunkSizeBytes: CHUNK_SIZE_BYTES,
      storageBackend: isGitHubConfigured ? 'github' : 'disk',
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

      if (!localUser || !verifyPassword(currentPassword, localUser.password_hash)) {
        res.status(401).json({ error: 'Current password is incorrect.' });
        return;
      }

      const newHash = hashPassword(newPassword);
      db.prepare('UPDATE app_users SET password_hash = ? WHERE id = ?').run(newHash, userId);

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
      await syncUserGitHubAssetsIfEmpty(userId);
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

  app.post('/api/buckets', requireAuth, (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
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

      const bucket = db
        .prepare('SELECT * FROM user_buckets WHERE id = ? AND user_id = ?')
        .get(bucketId, userId) as unknown as DbBucketRow | undefined;

      if (!bucket) {
        res.status(404).json({ error: 'Storage bucket not found.' });
        return;
      }

      const bucketFiles = db
        .prepare(
          'SELECT storage_key, is_folder, storage_backend, github_asset_id FROM user_files WHERE user_id = ? AND bucket_id = ?'
        )
        .all(userId, bucketId) as unknown as Array<{
        storage_key: string;
        is_folder: number;
        storage_backend: string;
        github_asset_id: string;
      }>;

      for (const f of bucketFiles) {
        if (!f.is_folder) {
          if (f.storage_backend === 'github' && f.github_asset_id) {
            await deleteGitHubAsset(f.github_asset_id);
          } else {
            const diskPath = resolveSafeDiskPath(UPLOADS_DIR, ...f.storage_key.split('/'));
            await fs.promises.unlink(diskPath).catch(() => undefined);
          }
        }
      }

      const bucketDiskDir = resolveSafeDiskPath(UPLOADS_DIR, userId, bucket.slug);
      await fs.promises.rm(bucketDiskDir, { recursive: true, force: true }).catch(() => undefined);

      db.prepare('DELETE FROM user_files WHERE user_id = ? AND bucket_id = ?').run(userId, bucketId);
      db.prepare('DELETE FROM user_buckets WHERE id = ? AND user_id = ?').run(bucketId, userId);

      res.status(204).end();
    } catch (err) {
      console.error('Delete bucket error:', err);
      res.status(500).json({ error: 'Failed to delete storage bucket.' });
    }
  });

  app.get('/api/files', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      await syncUserGitHubAssetsIfEmpty(userId);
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

  app.post('/api/folders', requireAuth, (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      const bucketId = String(req.body?.bucketId || '').trim();
      const rawName = String(req.body?.name || '');
      const folderName = sanitizeFileName(rawName).replace(/\//g, '');
      const parentFolder = sanitizeFolderPath(String(req.body?.folderPath || ''));

      const bucket = db
        .prepare('SELECT * FROM user_buckets WHERE id = ? AND user_id = ?')
        .get(bucketId, userId) as unknown as DbBucketRow | undefined;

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

  // Fast single-request direct upload (streams directly to GitHub Release V1.0 or disk)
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

      let publicUrl = '';
      let storageBackend: 'github' | 'disk' = 'disk';
      let githubAssetId = '';

      if (isGitHubConfigured) {
        const uploaded = await uploadToGitHubRelease({
          userId,
          fileName: safeName,
          mimeType,
          contentLength: payloadBuffer.length,
          createBody: () => payloadBuffer,
        });
        publicUrl = uploaded.browserDownloadUrl;
        storageBackend = 'github';
        githubAssetId = uploaded.assetId;
      } else {
        const finalDiskPath = resolveSafeDiskPath(UPLOADS_DIR, ...storageKey.split('/'));
        await fs.promises.mkdir(path.dirname(finalDiskPath), { recursive: true });
        await fs.promises.writeFile(finalDiskPath, payloadBuffer);
        publicUrl = buildPublicFileUrl(req, storageKey);
      }

      db.prepare(
        `INSERT INTO user_files
          (id, user_id, bucket_id, file_name, folder_path, storage_key, mime_type, size_bytes, is_folder, public_url, storage_backend, github_asset_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`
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
        storageBackend,
        githubAssetId,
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

  // Initialize chunked upload (up to 2 GB for GitHub Release, or 6 GB on disk)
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
          error: isGitHubConfigured
            ? 'File exceeds the 2 GB GitHub Release asset size limit.'
            : 'File exceeds the 6 GB maximum upload limit.',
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
      let publicUrl = '';
      let storageBackend: 'github' | 'disk' = 'disk';
      let githubAssetId = '';

      if (isGitHubConfigured) {
        const uploaded = await uploadToGitHubRelease({
          userId: session.userId,
          fileName: session.fileName,
          mimeType: session.mimeType,
          contentLength: session.fileSize,
          createBody: () =>
            Readable.toWeb(
              fs.createReadStream(session.tempFilePath, { highWaterMark: 1024 * 1024 })
            ) as unknown as ReadableStream<Uint8Array>,
        });
        publicUrl = uploaded.browserDownloadUrl;
        storageBackend = 'github';
        githubAssetId = uploaded.assetId;
        await fs.promises.unlink(session.tempFilePath).catch(() => undefined);
      } else {
        const finalDiskPath = resolveSafeDiskPath(UPLOADS_DIR, ...session.storageKey.split('/'));
        await fs.promises.mkdir(path.dirname(finalDiskPath), { recursive: true });
        try {
          await fs.promises.rename(session.tempFilePath, finalDiskPath);
        } catch {
          await fs.promises.copyFile(session.tempFilePath, finalDiskPath);
          await fs.promises.unlink(session.tempFilePath).catch(() => undefined);
        }
        publicUrl = buildPublicFileUrl(req, session.storageKey);
      }

      db.prepare(
        `INSERT INTO user_files
          (id, user_id, bucket_id, file_name, folder_path, storage_key, mime_type, size_bytes, is_folder, public_url, storage_backend, github_asset_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`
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
        storageBackend,
        githubAssetId,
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

      const target = db
        .prepare('SELECT * FROM user_files WHERE id = ? AND user_id = ?')
        .get(fileId, userId) as unknown as DbFileRow | undefined;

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

        for (const child of children) {
          if (!child.is_folder) {
            if (child.storage_backend === 'github' && child.github_asset_id) {
              await deleteGitHubAsset(child.github_asset_id);
            } else {
              const childDisk = resolveSafeDiskPath(UPLOADS_DIR, ...child.storage_key.split('/'));
              await fs.promises.unlink(childDisk).catch(() => undefined);
            }
          }
          db.prepare('DELETE FROM user_files WHERE id = ? AND user_id = ?').run(child.id, userId);
        }

        const diskFolder = resolveSafeDiskPath(UPLOADS_DIR, ...target.storage_key.split('/'));
        await fs.promises.rm(diskFolder, { recursive: true, force: true }).catch(() => undefined);
      } else {
        if (target.storage_backend === 'github' && target.github_asset_id) {
          await deleteGitHubAsset(target.github_asset_id);
        } else {
          const fileDisk = resolveSafeDiskPath(UPLOADS_DIR, ...target.storage_key.split('/'));
          await fs.promises.unlink(fileDisk).catch(() => undefined);
        }
      }

      db.prepare('DELETE FROM user_files WHERE id = ? AND user_id = ?').run(fileId, userId);
      res.status(204).end();
    } catch (err) {
      console.error('Delete file error:', err);
      res.status(500).json({ error: 'Failed to delete item.' });
    }
  });

  // Server-side live URL verification (handles external GitHub Release redirects without browser CORS errors)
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
      const checkRes = await fetch(serialized.public_url, {
        method: 'HEAD',
        redirect: 'follow',
      });

      if (checkRes.ok) {
        res.json({ live: true, status: checkRes.status });
        return;
      }

      if (target.storage_backend === 'github' && target.github_asset_id && isGitHubConfigured) {
        const owner = encodeURIComponent(GITHUB_OWNER);
        const repo = encodeURIComponent(GITHUB_REPO);
        const apiCheck = await fetch(
          `https://api.github.com/repos/${owner}/${repo}/releases/assets/${encodeURIComponent(target.github_asset_id)}`,
          { headers: getGitHubApiHeaders() }
        );
        res.json({ live: apiCheck.ok, status: apiCheck.status });
        return;
      }

      res.json({ live: false, status: checkRes.status });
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
      const { createServer: createViteServer } = await import('vite');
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

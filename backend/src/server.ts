import Fastify from 'fastify';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import multipart from '@fastify/multipart';
import { Pool, type PoolClient } from 'pg';
import Redis from 'ioredis';
import crypto from 'crypto';
import {
  DEFAULT_CONFIG, LogLevel, RuntimeConfig,
  cryptoHelper, decryptString, deriveKey, encryptString,
  hashPassword, verifyPasswordHash, safeJsonParse,
} from './core';
import { registerServerPart2 } from './server_part2';
import { registerServerPart3 } from './server_part3';
import { registerServerPart4 } from './server_part4';
import { TgClusterEngine } from './tgCore';
import { PluginClusterEngine, STARTER_PLUGINS, compilePluginCode } from './pluginCore';
import { ServiceProfile, ServiceRole, cleanOverrides, cleanProfile, defaultBalancerForSlug } from './nodeSettings';

const MASTER_SECRET_ENV = process.env.MASTER_SECRET || 'dev_secret_change_me';
if (MASTER_SECRET_ENV === 'dev_secret_change_me') {
  console.warn('⚠️ [SECURITY] MASTER_SECRET не задан или равен дефолтному! Задайте сложный пароль в .env для продакшена.');
}
export const MASTER_KEY = deriveKey(MASTER_SECRET_ENV);
export const pool = new Pool({ connectionString: process.env.DATABASE_URL });
export const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379');
export const DOWNLOAD_TEMP_DIR = '/tmp/vc_downloads';

export const L1_CACHE_MAX_BYTES = Math.max(32, Number(process.env.L1_CACHE_MAX_MB || 192)) * 1024 * 1024;
const FILE_META_TTL_MS = 30_000;
export const THUMB_REDIS_TTL_SEC = 3600;
export const MAX_THUMB_BYTES = 512 * 1024;

const DEFAULT_TG_PROFILE: ServiceProfile = {
  throttle_ms: 250,
  cooldown_sec: 5,
  max_retries: 4,
  timeout_sec: 120,
  max_chunk_mb: 190,
  ...defaultBalancerForSlug('tg'),
};

let runtimeConfig: RuntimeConfig = { ...DEFAULT_CONFIG };
let tgProfile: ServiceProfile = { ...DEFAULT_TG_PROFILE };
export const getConfig = () => runtimeConfig;
export function getRuntimeConfig(): RuntimeConfig {
  return runtimeConfig;
}
let logsCounter = 0;

// --- МАСКИРОВАНИЕ СЕКРЕТОВ В ЛОГАХ ---
function maskSecrets(str: string): string {
  if (!str) return str;
  return str
    .replace(/(Bearer\s+)[A-Za-z0-9_\-\.]{8,}/gi, '$1***')
    .replace(/((?:token|access_token|refresh_token|secret|password|api_key|auth|session_enc|bot_token)=)[^&\s"']+/gi, '$1***')
    .replace(/("token"\s*:\s*")[^"]+(")/gi, '$1***$2')
    .replace(/("refreshToken"\s*:\s*")[^"]+(")/gi, '$1***$2')
    .replace(/("password"\s*:\s*")[^"]+(")/gi, '$1***$2')
    .replace(/("token_enc"\s*:\s*")[^"]+(")/gi, '$1***$2')
    .replace(/("community_token_enc"\s*:\s*")[^"]+(")/gi, '$1***$2');
}

export function writeLog(level: LogLevel, category: string, message: string, meta?: Record<string, any>) {
  const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const safeMsg = maskSecrets(message);
  const safeMeta = meta ? safeJsonParse(maskSecrets(JSON.stringify(meta)), null, 'object') : null;
  const metaStr = safeMeta ? ` | ${JSON.stringify(safeMeta)}` : '';
  const line = `[${ts}] [${level}] [${category}] ${safeMsg}${metaStr}`;
  if (level === 'ERROR') console.error(line);
  else if (level === 'WARN') console.warn(line);
  else console.log(line);

  pool.query('INSERT INTO system_logs (level, category, message, meta) VALUES ($1,$2,$3,$4)', [level, category, safeMsg, safeMeta ? JSON.stringify(safeMeta) : null])
    .then(() => {
      logsCounter++;
      if (logsCounter % 50 === 0) {
        const limit = Math.max(100, runtimeConfig.log_retention_limit || 2000);
        pool.query('DELETE FROM system_logs WHERE id NOT IN (SELECT id FROM system_logs ORDER BY id DESC LIMIT $1)', [limit]).catch(() => {});
      }
    })
    .catch(() => {});
}

export const tgEngine = new TgClusterEngine(redis, cryptoHelper as any, getConfig, writeLog);
export const pluginEngine = new PluginClusterEngine(redis, cryptoHelper, getConfig, writeLog);

pluginEngine.setOnNodeConfigSave(async (nodeId, nextConfig) => {
  await pool.query(
    'UPDATE plugin_storage_nodes SET config_enc = $1 WHERE id = $2',
    [encryptString(JSON.stringify(nextConfig), MASTER_KEY), nodeId]
  );
});

interface InFlightFetch {
  promise: Promise<Buffer>;
  urgent: boolean;
  startedAt: number;
}
export const inFlightFetches = new Map<string, InFlightFetch>();
export const inFlightChunkUploads = new Map<string, Promise<any>>();
const lastTgThrottle = { ts: 0 };

// --- RATE LIMIT ДЛЯ AUTH (защита от брутфорса) ---
export const authAttempts = new Map<string, { count: number; resetAt: number }>();
function checkAuthRateLimit(ip: string): boolean {
  const now = Date.now();
  const entry = authAttempts.get(ip);
  if (!entry || entry.resetAt <= now) {
    authAttempts.set(ip, { count: 1, resetAt: now + 5 * 60_000 });
    return true;
  }
  entry.count++;
  return entry.count <= 15;
}

// --- ЖИВАЯ ОТЛАДКА СТРИМИНГА ДЛЯ ПЛЕЕРА (чисто в RAM, с TTL-очисткой) ---
export interface StreamDebugEvent {
  ts: number;
  kind: 'range' | 'l1' | 'redis' | 'ok' | 'fail' | 'hedge' | 'abort' | 'warn';
  chunk?: number;
  source?: string;
  ms?: number;
  mbps?: number;
  detail: string;
}
export interface ActiveAttempt {
  attemptId: string;
  fileId: string;
  chunkIndex: number;
  slug: string;
  nodeId: string;
  startedAt: number;
  urgent: boolean;
}
export const activeMirrorAttempts = new Map<string, ActiveAttempt>();
export const fileStreamEvents = new Map<string, StreamDebugEvent[]>();

export function pushStreamEvent(fileId: string, ev: Omit<StreamDebugEvent, 'ts'>) {
  let list = fileStreamEvents.get(fileId);
  if (!list) {
    list = [];
    fileStreamEvents.set(fileId, list);
  }
  list.unshift({ ts: Date.now(), ...ev });
  if (list.length > 40) list.length = 40;
}

// --- L1 RAM LRU CACHE (расшифрованные чанки для мгновенных Range-запросов видео) ---
export interface L1Entry { buf: Buffer; size: number; fileId: string; }
export const l1PlainCache = new Map<string, L1Entry>();
export let l1UsedBytes = 0;
export let l1Hits = 0;
export let redisHits = 0;
export function bumpRedisHits() { redisHits++; }

export function l1Get(chunkId: string): Buffer | null {
  const entry = l1PlainCache.get(chunkId);
  if (!entry) return null;
  l1PlainCache.delete(chunkId);
  l1PlainCache.set(chunkId, entry);
  l1Hits++;
  return entry.buf;
}

export function l1Set(chunkId: string, fileId: string, buf: Buffer) {
  if (!buf.length || buf.length > Math.min(L1_CACHE_MAX_BYTES / 2, 48 * 1024 * 1024)) return;
  const existing = l1PlainCache.get(chunkId);
  if (existing) {
    l1UsedBytes -= existing.size;
    l1PlainCache.delete(chunkId);
  }
  while (l1UsedBytes + buf.length > L1_CACHE_MAX_BYTES && l1PlainCache.size > 0) {
    const oldestKey = l1PlainCache.keys().next().value;
    if (!oldestKey) break;
    const oldest = l1PlainCache.get(oldestKey);
    if (oldest) l1UsedBytes -= oldest.size;
    l1PlainCache.delete(oldestKey);
  }
  l1PlainCache.set(chunkId, { buf, size: buf.length, fileId });
  l1UsedBytes += buf.length;
}

function l1DeleteChunk(chunkId: string) {
  const entry = l1PlainCache.get(chunkId);
  if (!entry) return;
  l1UsedBytes -= entry.size;
  l1PlainCache.delete(chunkId);
}

function l1DeleteFile(fileId: string) {
  for (const [k, v] of l1PlainCache.entries()) {
    if (v.fileId === fileId) {
      l1UsedBytes -= v.size;
      l1PlainCache.delete(k);
    }
  }
}

// --- RAM CACHE ДЛЯ МЕТАДАННЫХ ФАЙЛА И КАРТЫ ЧАНКОВ ---
export interface CachedFileMeta {
  file: any;
  dek: Buffer;
  chunkRows: any[];
  chunkSize: number;
  totalSize: number;
  isVideo: boolean;
  expiresAt: number;
}
export const fileMetaCache = new Map<string, CachedFileMeta>();

export function invalidateFileMeta(fileId: string) {
  fileMetaCache.delete(fileId);
}

function isVideoFile(file: { mime_type?: string | null; name?: string | null }): boolean {
  return String(file.mime_type || '').startsWith('video/') || /\.(mp4|mov|m4v|mkv|webm|avi)$/i.test(String(file.name || ''));
}

export async function getCachedFileMeta(fileId: string): Promise<CachedFileMeta | null> {
  const now = Date.now();
  const cached = fileMetaCache.get(fileId);
  if (cached && cached.expiresAt > now) return cached;

  const file = (await pool.query('SELECT * FROM vfs_nodes WHERE id=$1', [fileId])).rows[0];
  if (!file) return null;
  const chunkRows = (await pool.query('SELECT * FROM file_chunks WHERE file_id=$1 ORDER BY chunk_index ASC', [fileId])).rows;
  const meta: CachedFileMeta = {
    file,
    dek: Buffer.from(decryptString(file.encrypted_dek, MASTER_KEY), 'hex'),
    chunkRows,
    chunkSize: Number(file.chunk_size_bytes) || 16 * 1024 * 1024,
    totalSize: Number(file.size_bytes),
    isVideo: isVideoFile(file),
    expiresAt: now + FILE_META_TTL_MS,
  };
  if (fileMetaCache.size > 500) {
    const firstKey = fileMetaCache.keys().next().value;
    if (firstKey) fileMetaCache.delete(firstKey);
  }
  fileMetaCache.set(fileId, meta);
  return meta;
}

// --- МЕТРИКИ НОД, EWMA СКОРОСТИ / TTFB (с сохранением в Redis), ОШИБОК И КВОТ ---
export const nodeInFlightDownloads = new Map<string, number>();
export const nodeSpeedMbps = new Map<string, number>();
export const nodeLatencyMs = new Map<string, number>();
export const nodeErrorStreak = new Map<string, number>();
const nodeLastErrorAt = new Map<string, number>();
const nodeStatsLastSavedAt = new Map<string, number>();
export const serviceQuotaBlockedUntil = new Map<string, number>();
export const weightedWriteCursor = { value: 0 };

export function recordNodeDownloadMetrics(nodeId: string, bytes: number, ms: number) {
  if (ms <= 0 || bytes <= 0) return;
  const sampleMbps = (bytes / 1024 / 1024) / Math.max(0.02, ms / 1000);
  const prevSpeed = nodeSpeedMbps.get(nodeId);
  const nextSpeed = prevSpeed !== undefined ? prevSpeed * 0.65 + sampleMbps * 0.35 : sampleMbps;
  nodeSpeedMbps.set(nodeId, nextSpeed);

  const prevLat = nodeLatencyMs.get(nodeId);
  const nextLat = prevLat !== undefined ? prevLat * 0.6 + ms * 0.4 : ms;
  nodeLatencyMs.set(nodeId, nextLat);

  nodeErrorStreak.set(nodeId, 0);

  const now = Date.now();
  if (now - (nodeStatsLastSavedAt.get(nodeId) || 0) > 3000) {
    nodeStatsLastSavedAt.set(nodeId, now);
    redis.set(
      `nodestats:${nodeId}`,
      JSON.stringify({ speedMbps: Number(nextSpeed.toFixed(2)), latencyMs: Math.round(nextLat) }),
      'EX',
      7 * 86400
    ).catch(() => {});
  }
}

export async function restoreNodeStatsFromRedis() {
  const keys = await redis.keys('nodestats:*').catch(() => [] as string[]);
  for (const k of keys) {
    try {
      const raw = await redis.get(k);
      if (!raw) continue;
      const d = safeJsonParse<Record<string, any>>(raw, {}, 'object');
      if (!d) continue;
      const nodeId = k.slice('nodestats:'.length);
      if (Number.isFinite(d.speedMbps) && d.speedMbps > 0) nodeSpeedMbps.set(nodeId, d.speedMbps);
      if (Number.isFinite(d.latencyMs) && d.latencyMs > 0) nodeLatencyMs.set(nodeId, d.latencyMs);
    } catch {}
  }
}

export function recordNodeError(nodeId: string) {
  nodeErrorStreak.set(nodeId, (nodeErrorStreak.get(nodeId) || 0) + 1);
  nodeLastErrorAt.set(nodeId, Date.now());
}

function utcDayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function nextUtcMidnightMs(): number {
  const d = new Date();
  d.setUTCHours(24, 2, 0, 0);
  return d.getTime();
}

export function isQuotaError(msg: string): boolean {
  return /UPLOAD_DAILY_QUOTA|daily[_\s-]?quota|quota[_\s-]?exceeded|HTTP\s*429.*quota/i.test(String(msg || ''));
}

// VK flood-control (error_code 9) и общие rate-limit ответы — не суточная квота,
// но сервис надо временно исключить из записи, иначе repair/ретраи долбят VK нонстопом.
export function isFloodControlError(msg: string): boolean {
  return /VK API \[9\]|flood control|too many requests|rate limit|HTTP\s*429/i.test(String(msg || ''));
}

const floodBlockedUntil = new Map<string, number>();

export function markServiceFloodBlocked(serviceKey: string, reason: string) {
  const until = Date.now() + 5 * 60_000;
  floodBlockedUntil.set(serviceKey, until);
  redis.set(`flood:block:${serviceKey}`, String(until), 'PX', 5 * 60_000).catch(() => {});
  writeLog('WARN', 'UPLOAD', `Сервис [${serviceKey}] исключён из записи на 5 мин (flood-control): ${reason}`);
}

export function isServiceFloodBlocked(serviceKey: string): boolean {
  const until = floodBlockedUntil.get(serviceKey) || 0;
  if (!until) return false;
  if (Date.now() >= until) {
    floodBlockedUntil.delete(serviceKey);
    return false;
  }
  return true;
}

export async function restoreFloodBlocksFromRedis() {
  const keys = await redis.keys('flood:block:*').catch(() => [] as string[]);
  const now = Date.now();
  for (const k of keys) {
    const val = Number(await redis.get(k).catch(() => 0));
    if (val > now) floodBlockedUntil.set(k.slice('flood:block:'.length), val);
  }
}

export function isPermanentHttpError(msg: string): boolean {
  return /HTTP\s*(401|403|404|410)\b/i.test(String(msg || ''));
}

export function markServiceQuotaBlocked(serviceKey: string, reason: string) {
  const until = nextUtcMidnightMs();
  serviceQuotaBlockedUntil.set(serviceKey, until);
  redis.set(`quota:block:${serviceKey}`, String(until), 'PX', Math.max(60_000, until - Date.now())).catch(() => {});
  writeLog('WARN', 'UPLOAD', `Сервис [${serviceKey}] поставлен на паузу по суточной квоте до ${new Date(until).toISOString().slice(0, 16)}Z: ${reason}`);
}

export function isServiceQuotaBlocked(serviceKey: string): boolean {
  const until = serviceQuotaBlockedUntil.get(serviceKey) || 0;
  if (!until) return false;
  if (Date.now() >= until) {
    serviceQuotaBlockedUntil.delete(serviceKey);
    return false;
  }
  return true;
}

export async function addDailyUploadBytes(serviceKey: string, bytes: number) {
  if (bytes <= 0) return;
  const key = `quota:up:${serviceKey}:${utcDayKey()}`;
  try {
    const next = await redis.incrby(key, bytes);
    if (next === bytes) await redis.expire(key, 60 * 60 * 30);
    const pol = getServiceBalancerPolicy(serviceKey);
    if (pol.daily_quota_mb > 0 && next >= pol.daily_quota_mb * 1024 * 1024) {
      markServiceQuotaBlocked(serviceKey, `Достигнут лимит ${pol.daily_quota_mb} МБ/сутки`);
    }
  } catch {}
}

export async function getDailyUploadBytes(serviceKey: string): Promise<number> {
  const v = await redis.get(`quota:up:${serviceKey}:${utcDayKey()}`).catch(() => null);
  return Number(v || 0);
}

interface ResolvedBalancerPolicy {
  role: ServiceRole;
  write_weight: number;
  read_priority: number;
  only_fallback: boolean;
  daily_quota_mb: number;
}

export function getServiceBalancerPolicy(serviceKey: string): ResolvedBalancerPolicy {
  const cleanKey = serviceKey.startsWith('plugin:') ? serviceKey.slice('plugin:'.length) : serviceKey;
  if (cleanKey === 'tg') {
    const def = defaultBalancerForSlug('tg');
    return {
      role: tgProfile.role ?? def.role,
      write_weight: tgProfile.write_weight ?? def.write_weight,
      read_priority: tgProfile.read_priority ?? def.read_priority,
      only_fallback: tgProfile.only_fallback ?? def.only_fallback,
      daily_quota_mb: tgProfile.daily_quota_mb ?? def.daily_quota_mb,
    };
  }
  const def = defaultBalancerForSlug(cleanKey);
  const plugin = pluginEngine.getPluginBySlug(cleanKey);
  const s: Record<string, any> = plugin?.settings_json || {};
  return {
    role: s.role === 'hot' || s.role === 'warm' || s.role === 'cold' ? s.role : def.role,
    write_weight: typeof s.write_weight === 'number' ? s.write_weight : def.write_weight,
    read_priority: typeof s.read_priority === 'number' ? s.read_priority : def.read_priority,
    only_fallback: typeof s.only_fallback === 'boolean' ? s.only_fallback : def.only_fallback,
    daily_quota_mb: typeof s.daily_quota_mb === 'number' ? s.daily_quota_mb : def.daily_quota_mb,
  };
}

export function roleScoreBonus(role: ServiceRole): number {
  if (role === 'hot') return 1.0;
  if (role === 'warm') return 0.65;
  return 0.25;
}

export interface DownloadJob {
  id: string; fileId: string; userId: string; fileName: string; mimeType: string;
  totalSize: number; totalChunks: number; doneChunks: number;
  status: 'assembling' | 'ready' | 'error'; error?: string; filePath: string;
  expiresAt: number; counted?: boolean;
}
export const downloadJobs = new Map<string, DownloadJob>();

export interface ReplicationJob {
  id: string; fileId: string; userId: string; fileName: string; target: string; targetLabel: string;
  totalChunks: number; doneChunks: number; skippedChunks: number;
  status: 'running' | 'done' | 'error' | 'cancelled'; error?: string; cancelled?: boolean; expiresAt: number;
}
export const replicationJobs = new Map<string, ReplicationJob>();

export async function applyTgThrottle() {
  const ms = Math.max(0, tgProfile.throttle_ms || 0);
  if (!ms) return;
  const now = Date.now();
  const wait = ms - (now - lastTgThrottle.ts);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastTgThrottle.ts = Date.now();
}

async function migrateLegacyToPlugins() {
  const { rows: pRows } = await pool.query('SELECT id, slug FROM storage_plugins');
  const pluginBySlug = new Map(pRows.map((r) => [String(r.slug), String(r.id)]));

  const hasTable = async (name: string) => {
    const r = await pool.query('SELECT to_regclass($1) AS t', [`public.${name}`]);
    return Boolean(r.rows[0]?.t);
  };

  const vkPid = pluginBySlug.get('vk');
  if (vkPid && (await hasTable('vk_storage_nodes'))) {
    const { rows: vkNodes } = await pool.query('SELECT * FROM vk_storage_nodes');
    for (const r of vkNodes) {
      const cfg = { groupId: Number(r.group_id || 0), peerId: Number(r.peer_id || 0), token: decryptString(r.community_token_enc, MASTER_KEY) };
      await pool.query(
        `INSERT INTO plugin_storage_nodes (id, plugin_id, name, config_enc, is_active, total_bytes, settings_json, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8) ON CONFLICT (id) DO NOTHING`,
        [r.id, vkPid, r.name, encryptString(JSON.stringify(cfg), MASTER_KEY), r.is_active, r.total_bytes || 0, JSON.stringify(r.settings_json || {}), r.created_at]
      );
    }
    await pool.query(
      `INSERT INTO plugin_chunk_refs (file_id, chunk_id, plugin_id, node_id, meta_json, size_bytes)
       SELECT c.file_id, c.id, $1, c.vk_node_id,
         jsonb_build_object('ownerId', c.vk_owner_id, 'docId', c.vk_doc_id, 'accessKey', COALESCE(c.vk_access_key, ''), 'convMsgId', COALESCE(c.vk_conv_msg_id, 0)),
         c.size_bytes
       FROM file_chunks c JOIN plugin_storage_nodes pn ON pn.id = c.vk_node_id
       WHERE c.vk_node_id IS NOT NULL AND c.vk_doc_id IS NOT NULL ON CONFLICT (chunk_id, node_id) DO NOTHING`,
      [vkPid]
    );
  }

  const mxPid = pluginBySlug.get('matrix');
  if (mxPid && (await hasTable('matrix_storage_nodes'))) {
    const { rows: mxNodes } = await pool.query('SELECT * FROM matrix_storage_nodes');
    for (const r of mxNodes) {
      const cfg = { homeserver: String(r.homeserver), roomId: String(r.room_id), token: decryptString(r.access_token_enc, MASTER_KEY) };
      await pool.query(
        `INSERT INTO plugin_storage_nodes (id, plugin_id, name, config_enc, is_active, total_bytes, settings_json, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8) ON CONFLICT (id) DO NOTHING`,
        [r.id, mxPid, r.name, encryptString(JSON.stringify(cfg), MASTER_KEY), r.is_active, r.total_bytes || 0, JSON.stringify(r.settings_json || {}), r.created_at]
      );
    }
    await pool.query(
      `INSERT INTO plugin_chunk_refs (file_id, chunk_id, plugin_id, node_id, meta_json, size_bytes)
       SELECT c.file_id, c.id, $1, c.mx_node_id, jsonb_build_object('mxcUri', c.mx_mxc_uri, 'eventId', COALESCE(c.mx_event_id, '')), c.size_bytes
       FROM file_chunks c JOIN plugin_storage_nodes pn ON pn.id = c.mx_node_id
       WHERE c.mx_node_id IS NOT NULL AND c.mx_mxc_uri IS NOT NULL ON CONFLICT (chunk_id, node_id) DO NOTHING`,
      [mxPid]
    );
  }

  const stPid = pluginBySlug.get('stoat');
  if (stPid && (await hasTable('stoat_storage_nodes'))) {
    const { rows: stNodes } = await pool.query('SELECT * FROM stoat_storage_nodes');
    for (const r of stNodes) {
      const cfg = { apiUrl: String(r.api_url), autumnUrl: String(r.autumn_url || ''), channelId: String(r.channel_id), tokenType: r.token_type === 'session' ? 'session' : 'bot', token: decryptString(r.token_enc, MASTER_KEY) };
      await pool.query(
        `INSERT INTO plugin_storage_nodes (id, plugin_id, name, config_enc, is_active, total_bytes, settings_json, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8) ON CONFLICT (id) DO NOTHING`,
        [r.id, stPid, r.name, encryptString(JSON.stringify(cfg), MASTER_KEY), r.is_active, r.total_bytes || 0, JSON.stringify(r.settings_json || {}), r.created_at]
      );
    }
    await pool.query(
      `INSERT INTO plugin_chunk_refs (file_id, chunk_id, plugin_id, node_id, meta_json, size_bytes)
       SELECT c.file_id, c.id, $1, c.st_node_id, jsonb_build_object('fileId', c.st_file_id, 'messageId', COALESCE(c.st_message_id, '')), c.size_bytes
       FROM file_chunks c JOIN plugin_storage_nodes pn ON pn.id = c.st_node_id
       WHERE c.st_node_id IS NOT NULL AND c.st_file_id IS NOT NULL ON CONFLICT (chunk_id, node_id) DO NOTHING`,
      [stPid]
    );
  }
}

export async function ensureSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS system_settings (
      key TEXT PRIMARY KEY, value_json JSONB NOT NULL, updated_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS system_logs (
      id BIGSERIAL PRIMARY KEY, level TEXT NOT NULL, category TEXT NOT NULL,
      message TEXT NOT NULL, meta JSONB, created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_system_logs_created ON system_logs(id DESC);
    CREATE TABLE IF NOT EXISTS tg_storage_nodes (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), name TEXT NOT NULL, chat_id TEXT NOT NULL,
      bot_token_enc TEXT, mode TEXT DEFAULT 'bot_api', session_enc TEXT,
      api_id_override INT, api_hash_override TEXT, is_active BOOLEAN DEFAULT true,
      total_bytes BIGINT DEFAULT 0, settings_json JSONB DEFAULT '{}'::jsonb, created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS storage_plugins (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
      badge TEXT NOT NULL, color TEXT DEFAULT '#8b5cf6', max_chunk_mb INT DEFAULT 16,
      throttle_ms INT DEFAULT 500, settings_json JSONB DEFAULT '{}'::jsonb,
      fields_json JSONB NOT NULL DEFAULT '[]'::jsonb, code TEXT NOT NULL,
      is_enabled BOOLEAN DEFAULT true, created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS plugin_storage_nodes (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      plugin_id UUID NOT NULL REFERENCES storage_plugins(id) ON DELETE CASCADE,
      name TEXT NOT NULL, config_enc TEXT NOT NULL, is_active BOOLEAN DEFAULT true,
      total_bytes BIGINT DEFAULT 0, settings_json JSONB DEFAULT '{}'::jsonb, created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS plugin_chunk_refs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      file_id UUID NOT NULL REFERENCES vfs_nodes(id) ON DELETE CASCADE,
      chunk_id UUID NOT NULL REFERENCES file_chunks(id) ON DELETE CASCADE,
      plugin_id UUID NOT NULL REFERENCES storage_plugins(id) ON DELETE CASCADE,
      node_id UUID NOT NULL REFERENCES plugin_storage_nodes(id) ON DELETE CASCADE,
      meta_json JSONB NOT NULL, size_bytes BIGINT NOT NULL, created_at TIMESTAMPTZ DEFAULT now(),
      UNIQUE(chunk_id, node_id)
    );
    CREATE INDEX IF NOT EXISTS idx_plugin_chunk_refs_file ON plugin_chunk_refs(file_id);
    CREATE INDEX IF NOT EXISTS idx_plugin_chunk_refs_chunk ON plugin_chunk_refs(chunk_id);

    CREATE TABLE IF NOT EXISTS file_thumbnails (
      file_id UUID PRIMARY KEY REFERENCES vfs_nodes(id) ON DELETE CASCADE,
      mime_type TEXT NOT NULL DEFAULT 'image/webp',
      data_enc BYTEA NOT NULL,
      iv_hex TEXT NOT NULL,
      auth_tag_hex TEXT NOT NULL,
      width INT,
      height INT,
      duration_sec INT,
      updated_at TIMESTAMPTZ DEFAULT now()
    );

    ALTER TABLE analytics_events ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now();
    ALTER TABLE tg_storage_nodes
      ALTER COLUMN bot_token_enc DROP NOT NULL,
      ADD COLUMN IF NOT EXISTS mode TEXT DEFAULT 'bot_api',
      ADD COLUMN IF NOT EXISTS session_enc TEXT,
      ADD COLUMN IF NOT EXISTS api_id_override INT,
      ADD COLUMN IF NOT EXISTS api_hash_override TEXT,
      ADD COLUMN IF NOT EXISTS settings_json JSONB DEFAULT '{}'::jsonb;
    ALTER TABLE storage_plugins ADD COLUMN IF NOT EXISTS settings_json JSONB DEFAULT '{}'::jsonb;
    ALTER TABLE plugin_storage_nodes ADD COLUMN IF NOT EXISTS settings_json JSONB DEFAULT '{}'::jsonb;
    ALTER TABLE file_chunks
      ADD COLUMN IF NOT EXISTS tg_node_id UUID REFERENCES tg_storage_nodes(id),
      ADD COLUMN IF NOT EXISTS tg_file_id TEXT,
      ADD COLUMN IF NOT EXISTS tg_message_id BIGINT,
      ADD COLUMN IF NOT EXISTS is_complete BOOLEAN DEFAULT true,
      ADD COLUMN IF NOT EXISTS last_error TEXT;
    ALTER TABLE file_chunks
      ALTER COLUMN vk_owner_id DROP NOT NULL,
      ALTER COLUMN vk_doc_id DROP NOT NULL,
      ALTER COLUMN vk_conv_msg_id DROP NOT NULL;
    ALTER TABLE vfs_nodes
      ADD COLUMN IF NOT EXISTS storage_policy TEXT DEFAULT 'raid1',
      ADD COLUMN IF NOT EXISTS chunk_size_bytes INT DEFAULT 16777216,
      ADD COLUMN IF NOT EXISTS total_chunks INT DEFAULT 0,
      ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'ready',
      ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT '{}'::text[],
      ADD COLUMN IF NOT EXISTS duration_sec INT,
      ADD COLUMN IF NOT EXISTS width INT,
      ADD COLUMN IF NOT EXISTS height INT,
      ADD COLUMN IF NOT EXISTS has_thumb BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS color TEXT,
      ADD COLUMN IF NOT EXISTS watch_position_sec INT NOT NULL DEFAULT 0;

    CREATE INDEX IF NOT EXISTS idx_vfs_nodes_tags ON vfs_nodes USING GIN(tags);
  `);

  for (const [key, val] of Object.entries(DEFAULT_CONFIG)) {
    await pool.query('INSERT INTO system_settings (key, value_json) VALUES ($1,$2::jsonb) ON CONFLICT (key) DO NOTHING', [key, JSON.stringify(val)]);
  }
  for (const tpl of STARTER_PLUGINS) {
    await pool.query(
      `INSERT INTO storage_plugins (slug, name, badge, color, max_chunk_mb, throttle_ms, settings_json, fields_json, code, is_enabled)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,true) ON CONFLICT (slug) DO NOTHING`,
      [tpl.slug, tpl.name, tpl.badge, tpl.color, tpl.max_chunk_mb, tpl.throttle_ms, JSON.stringify(tpl.settings_json || {}), JSON.stringify(tpl.fields_json), tpl.code]
    );
    if (!tpl.name.includes('\uFFFD')) {
      await pool.query(
        `UPDATE storage_plugins
         SET name = $1, fields_json = $2::jsonb, code = $3, updated_at = now()
         WHERE slug = $4
           AND (
             name LIKE '%' || chr(65533) || '%'
             OR fields_json::text LIKE '%' || chr(65533) || '%'
             OR code LIKE '%' || chr(65533) || '%'
             OR (slug = 'vk' AND fields_json::text NOT LIKE '%batchSize%')
             OR (slug = 'matrix' AND fields_json::text NOT LIKE '%refreshToken%')
           )`,
        [tpl.name, JSON.stringify(tpl.fields_json), tpl.code, tpl.slug]
      );
    }
  }
  await migrateLegacyToPlugins();
}

export async function restoreQuotaBlocksFromRedis() {
  const keys = await redis.keys('quota:block:*').catch(() => [] as string[]);
  const now = Date.now();
  for (const k of keys) {
    const val = Number(await redis.get(k).catch(() => 0));
    if (val > now) {
      serviceQuotaBlockedUntil.set(k.slice('quota:block:'.length), val);
    }
  }
  await restoreFloodBlocksFromRedis();
}

export async function reloadSettings() {
  const { rows } = await pool.query('SELECT key, value_json FROM system_settings');
  const next: any = { ...DEFAULT_CONFIG };
  let storedProfiles: any = {};
  for (const r of rows) {
    if (r.key === 'service_profiles') storedProfiles = r.value_json || {};
    else next[r.key] = r.value_json;
  }
  tgProfile = cleanProfile(storedProfiles.tg, { ...DEFAULT_TG_PROFILE, throttle_ms: next.tg_throttle_ms, cooldown_sec: next.tg_cooldown_sec });
  next.tg_throttle_ms = tgProfile.throttle_ms;
  next.tg_cooldown_sec = tgProfile.cooldown_sec;
  runtimeConfig = next as RuntimeConfig;
}

export async function reloadAllNodes() {
  const tgRows = await pool.query('SELECT * FROM tg_storage_nodes');
  await tgEngine.setNodes(tgRows.rows.map((r) => ({
    id: r.id, name: r.name, mode: r.mode || 'bot_api', chatId: String(r.chat_id),
    token: r.bot_token_enc ? decryptString(r.bot_token_enc, MASTER_KEY) : undefined,
    session: r.session_enc ? decryptString(r.session_enc, MASTER_KEY) : undefined,
    apiIdOverride: r.api_id_override ? Number(r.api_id_override) : undefined,
    apiHashOverride: r.api_hash_override || undefined, isActive: r.is_active,
  })));

  const plRows = await pool.query('SELECT * FROM storage_plugins ORDER BY created_at ASC');
  const plNodesRows = await pool.query('SELECT * FROM plugin_storage_nodes ORDER BY created_at ASC');
  pluginEngine.setState(
    plRows.rows.map((r) => ({
      id: r.id, slug: r.slug, name: r.name, badge: r.badge, color: r.color || '#8b5cf6',
      max_chunk_mb: Number(r.max_chunk_mb || 16), throttle_ms: Number(r.throttle_ms ?? 500),
      settings_json: cleanOverrides(r.settings_json),
      fields_json: Array.isArray(r.fields_json) ? r.fields_json : [], code: r.code, is_enabled: r.is_enabled,
    })),
    plNodesRows.rows.map((r) => ({
      id: r.id, pluginId: r.plugin_id, name: r.name,
      config: safeJsonParse(decryptString(r.config_enc, MASTER_KEY), {}, 'object'),
      settings: cleanOverrides(r.settings_json), isActive: r.is_active,
    }))
  );
}

// --- УДАЛЕНИЕ ПОДЕРЕВА VFS ИЗ ОБЛАКОВ + КАСКАДЫ БД (ТРАНЗАКЦИЯ) ---
// collect=true: только собрать данные (purgeVfsSubtreeFromCloud)
// collect=false: в рамках той же транзакции скорректировать total_bytes нод и
// каскадно удалить строки vfs_nodes (file_chunks / plugin_chunk_refs / file_thumbnails
// удаляются через ON DELETE CASCADE), затем вернуть id удалённых узлов
async function purgeSubtreeData(client: Pool | PoolClient, rootNodeIds: string[], collect: boolean): Promise<string[]> {
  const { rows: fileRows } = await client.query(
    `WITH RECURSIVE tree AS (
       SELECT id, type FROM vfs_nodes WHERE id = ANY($1::uuid[])
       UNION ALL SELECT v.id, v.type FROM vfs_nodes v JOIN tree t ON v.parent_id = t.id
     ) SELECT id FROM tree WHERE type = 'file'`,
    [rootNodeIds]
  );
  const fileIds = fileRows.map((r) => r.id);
  if (!fileIds.length) return [];

  for (const fid of fileIds) {
    l1DeleteFile(fid);
    invalidateFileMeta(fid);
    fileStreamEvents.delete(fid);
    redis.del(`thumb:${fid}`, `thumb:meta:${fid}`).catch(() => {});
  }

  const { rows: chunks } = await client.query('SELECT * FROM file_chunks WHERE file_id = ANY($1::uuid[])', [fileIds]);
  const { rows: plRefs } = await client.query('SELECT * FROM plugin_chunk_refs WHERE file_id = ANY($1::uuid[])', [fileIds]);
  if (collect) return fileIds;

  for (const c of chunks) {
    l1DeleteChunk(String(c.id));
    await redis.del(`chunk:id:${c.id}`).catch(() => {});
    if (c.tg_node_id) await client.query('UPDATE tg_storage_nodes SET total_bytes = GREATEST(0, total_bytes - $1) WHERE id = $2', [c.size_bytes, c.tg_node_id]);
  }
  for (const r of plRefs) {
    await client.query('UPDATE plugin_storage_nodes SET total_bytes = GREATEST(0, total_bytes - $1) WHERE id = $2', [r.size_bytes, r.node_id]);
  }

  await Promise.all([
    tgEngine.deleteChunks(chunks.filter((c) => c.tg_node_id && c.tg_message_id).map((c) => ({ tgNodeId: c.tg_node_id, tgFileId: c.tg_file_id, tgMessageId: Number(c.tg_message_id) }))),
    pluginEngine.deleteRefs(plRefs.map((r) => ({ id: String(r.id), pluginId: String(r.plugin_id), nodeId: String(r.node_id), meta: r.meta_json || {} }))),
  ]);

  // Каскадное удаление узлов из БД (дети рекурсивно вместе с родителями)
  const { rows: deleted } = await client.query(
    `WITH RECURSIVE tree AS (
       SELECT id FROM vfs_nodes WHERE id = ANY($1::uuid[])
       UNION ALL SELECT v.id FROM vfs_nodes v JOIN tree t ON v.parent_id = t.id
     ) DELETE FROM vfs_nodes v USING tree WHERE v.id = tree.id RETURNING v.id`,
    [rootNodeIds]
  );
  return deleted.map((r) => String(r.id));
}

export async function purgeVfsSubtreeFromCloud(rootNodeIds: string[]) {
  if (!rootNodeIds.length) return;
  await purgeSubtreeData(pool, rootNodeIds, true);
}

// Атомарное удаление подерева: purge из облаков + DELETE vfs_nodes в одной транзакции.
// При любом сбое — ROLLBACK: БД остаётся консистентной, purge можно повторить.
export async function deleteVfsSubtreeTransactional(rootNodeIds: string[]): Promise<string[]> {
  if (!rootNodeIds.length) return [];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const fileIds = await purgeSubtreeData(client, rootNodeIds, false);
    await client.query('COMMIT');
    return fileIds;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

const app = Fastify({ logger: false, bodyLimit: 4 * 1024 * 1024 });
app.register(cors, { origin: true });
app.register(jwt, { secret: process.env.JWT_SECRET || 'dev_jwt_secret' });
app.register(multipart, { limits: { fileSize: 500 * 1024 * 1024 } });

export async function authenticate(req: any, reply: any) {
  try {
    if (!req.headers.authorization && req.query?.token) req.headers.authorization = `Bearer ${req.query.token}`;
    await req.jwtVerify();
  } catch {
    return reply.code(401).send({ error: 'Unauthorized' });
  }
}

// --- AUTH ---
app.post('/api/auth/register', async (req: any, reply) => {
  if (!checkAuthRateLimit(req.ip)) return reply.code(429).send({ error: 'Слишком много попыток, подождите 5 минут' });
  if (!runtimeConfig.allow_registration) {
    const cnt = await pool.query('SELECT COUNT(*)::int AS c FROM users');
    if (cnt.rows[0].c > 0) return reply.code(403).send({ error: 'Регистрация отключена в настройках' });
  }
  const { email, password } = req.body || {};
  if (!email || !password) return reply.code(400).send({ error: 'Email и пароль обязательны' });
  const hash = await hashPassword(String(password));
  try {
    const { rows } = await pool.query('INSERT INTO users (email, password_hash) VALUES ($1,$2) RETURNING id, email, role', [email.toLowerCase(), hash]);
    const token = app.jwt.sign({ id: rows[0].id, email: rows[0].email }, { expiresIn: `${runtimeConfig.session_ttl_hours}h` });
    writeLog('INFO', 'AUTH', `Зарегистрирован пользователь ${rows[0].email}`);
    return { token, user: rows[0] };
  } catch { return reply.code(409).send({ error: 'Пользователь уже существует' }); }
});

// --- УДАЛЕНИЕ ПОЛЬЗОВАТЕЛЯ (ТРАНЗАКЦИЯ + КАСКАДЫ) ---
app.delete('/api/users/:id', { preHandler: authenticate }, async (req: any, reply) => {
  const targetId = req.params.id;
  if (String(targetId) === String(req.user.id)) return reply.code(400).send({ error: 'Нельзя удалить самого себя' });

  const user = (await pool.query('SELECT id, email FROM users WHERE id = $1', [targetId])).rows[0];
  if (!user) return reply.code(404).send({ error: 'Пользователь не найден' });

  // 1. Собираем все объекты пользователя и чистим их из облаков (вне транзакции — сеть)
  const { rows: rootRows } = await pool.query(
    `SELECT id FROM vfs_nodes WHERE user_id = $1 AND deleted_at IS NULL`,
    [targetId]
  );
  const rootIds = rootRows.map((r) => String(r.id));
  if (rootIds.length) {
    await purgeVfsSubtreeFromCloud(rootIds);
  }

  // 2. Атомарное удаление в БД: purge-данные + DELETE vfs_nodes + DELETE users
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (rootIds.length) await purgeSubtreeData(client, rootIds, false);
    await client.query(`DELETE FROM vfs_nodes WHERE user_id = $1`, [targetId]);
    await client.query(`DELETE FROM analytics_events WHERE user_id = $1`, [targetId]);
    await client.query(`DELETE FROM users WHERE id = $1`, [targetId]);
    await client.query('COMMIT');
  } catch (e: any) {
    await client.query('ROLLBACK').catch(() => {});
    writeLog('ERROR', 'AUTH', `Не удалось удалить пользователя ${user.email}: ${e.message}`);
    return reply.code(500).send({ error: e.message });
  } finally {
    client.release();
  }

  writeLog('WARN', 'AUTH', `Удалён пользователь ${user.email} (объектов в облаках: ${rootIds.length})`);
  return { ok: true, email: user.email, purgedRoots: rootIds.length };
});

app.post('/api/auth/login', async (req: any, reply) => {
  if (!checkAuthRateLimit(req.ip)) return reply.code(429).send({ error: 'Слишком много попыток, подождите 5 минут' });
  const { email, password } = req.body || {};
  const { rows } = await pool.query('SELECT id, email, role, password_hash FROM users WHERE email = $1', [email?.toLowerCase()]);
  if (!rows[0] || !(await verifyPasswordHash(String(password || ''), rows[0].password_hash))) {
    writeLog('WARN', 'AUTH', `Неудачный вход: ${email}`, { ip: req.ip });
    return reply.code(401).send({ error: 'Неверный email или пароль' });
  }
  // Ленивая миграция legacy-хеша (общая соль) на новый формат scrypt$<salt>$<hash> при успешном входе
  if (!String(rows[0].password_hash).startsWith('scrypt$')) {
    const newHash = await hashPassword(String(password || ''));
    await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [newHash, rows[0].id]).catch(() => {});
  }
  const token = app.jwt.sign({ id: rows[0].id, email: rows[0].email }, { expiresIn: `${runtimeConfig.session_ttl_hours}h` });
  writeLog('INFO', 'AUTH', `Вход в систему: ${rows[0].email}`);
  return { token, user: rows[0] };
});

// --- LOGS ---
app.get('/api/logs', { preHandler: authenticate }, async (req: any) => {
  const { level = '', category = '', q = '' } = req.query;
  const limit = Math.min(500, Number(req.query.limit || 200));
  const params: any[] = [];
  const where: string[] = [];
  if (level && level !== 'ALL') { params.push(level); where.push(`level = $${params.length}`); }
  if (category && category !== 'ALL') { params.push(category); where.push(`category = $${params.length}`); }
  if (q) { params.push(`%${q}%`); where.push(`message ILIKE $${params.length}`); }
  params.push(limit);
  const { rows } = await pool.query(`SELECT * FROM system_logs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT $${params.length}`, params);
  return rows;
});

app.delete('/api/logs', { preHandler: authenticate }, async () => {
  await pool.query('TRUNCATE TABLE system_logs');
  writeLog('INFO', 'SYSTEM', 'Журнал логов очищен');
  return { ok: true };
});

// --- SETTINGS & SERVICES ---
app.get('/api/settings', { preHandler: authenticate }, async () => runtimeConfig);

app.put('/api/settings', { preHandler: authenticate }, async (req: any) => {
  const patch: Record<string, any> = req.body || {};
  for (const key of Object.keys(DEFAULT_CONFIG) as (keyof RuntimeConfig)[]) {
    if (patch[key] === undefined) continue;
    let val: any = patch[key];
    const defVal: any = DEFAULT_CONFIG[key];
    if (typeof defVal === 'number') val = Number(val);
    if (typeof defVal === 'boolean') val = Boolean(val);
    await pool.query(
      `INSERT INTO system_settings (key, value_json, updated_at) VALUES ($1,$2::jsonb,now())
       ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = now()`,
      [key, JSON.stringify(val)]
    );
  }
  await reloadSettings();
  writeLog('INFO', 'SETTINGS', 'Настройки кластера обновлены');
  return runtimeConfig;
});

app.get('/api/services', { preHandler: authenticate }, async () => {
  const [tgC, plRows] = await Promise.all([
    pool.query(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE is_active)::int AS active FROM tg_storage_nodes`),
    pool.query(`SELECT p.*, COUNT(n.id)::int AS nodes_count, COUNT(n.id) FILTER (WHERE n.is_active)::int AS active_nodes_count FROM storage_plugins p LEFT JOIN plugin_storage_nodes n ON n.plugin_id = p.id GROUP BY p.id ORDER BY p.created_at ASC`),
  ]);

  const tgPol = getServiceBalancerPolicy('tg');
  const tgService = {
    key: 'tg', slug: 'tg', is_builtin: true, is_enabled: true,
    name: 'Telegram', badge: 'TG', color: '#0ea5e9',
    profile: { ...tgProfile, ...tgPol },
    quota_blocked_until: serviceQuotaBlockedUntil.get('tg') || null,
    daily_uploaded_mb: Number(((await getDailyUploadBytes('tg')) / 1024 / 1024).toFixed(1)),
    nodes_count: tgC.rows[0].total, active_nodes_count: tgC.rows[0].active,
  };

  const plugins = await Promise.all(plRows.rows.map(async (p) => {
    const pol = getServiceBalancerPolicy(p.slug);
    return {
      id: p.id, key: `plugin:${p.slug}`, slug: p.slug, is_builtin: false, is_enabled: p.is_enabled,
      name: p.name, badge: p.badge, color: p.color || '#8b5cf6',
      profile: {
        throttle_ms: p.settings_json?.throttle_ms ?? p.throttle_ms ?? 400,
        cooldown_sec: p.settings_json?.cooldown_sec ?? 5,
        max_retries: p.settings_json?.max_retries ?? 4,
        timeout_sec: p.settings_json?.timeout_sec ?? 120,
        max_chunk_mb: p.settings_json?.max_chunk_mb ?? p.max_chunk_mb ?? 16,
        ...pol,
      },
      quota_blocked_until: serviceQuotaBlockedUntil.get(p.slug) || null,
      daily_uploaded_mb: Number(((await getDailyUploadBytes(p.slug)) / 1024 / 1024).toFixed(1)),
      settings_json: p.settings_json || {}, fields_json: p.fields_json || [],
      code: p.code, throttle_ms: p.throttle_ms, max_chunk_mb: p.max_chunk_mb,
      nodes_count: p.nodes_count, active_nodes_count: p.active_nodes_count,
    };
  }));

  return [tgService, ...plugins];
});

app.put('/api/services/:key', { preHandler: authenticate }, async (req: any, reply) => {
  if (req.params.key !== 'tg') return reply.code(400).send({ error: 'Для плагинов используйте PUT /api/plugins/:id' });
  const nextTg = cleanProfile(req.body, tgProfile);
  const existing = (await pool.query(`SELECT value_json FROM system_settings WHERE key='service_profiles'`)).rows[0]?.value_json || {};
  await pool.query(
    `INSERT INTO system_settings (key, value_json, updated_at) VALUES ('service_profiles', $1::jsonb, now())
     ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = now()`,
    [JSON.stringify({ ...existing, tg: nextTg })]
  );
  for (const [k, v] of [['tg_throttle_ms', nextTg.throttle_ms], ['tg_cooldown_sec', nextTg.cooldown_sec]] as const) {
    await pool.query(
      `INSERT INTO system_settings (key, value_json, updated_at) VALUES ($1,$2::jsonb,now())
       ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = now()`,
      [k, JSON.stringify(v)]
    );
  }
  await reloadSettings();
  writeLog('INFO', 'SETTINGS', 'Обновлён профиль Telegram', tgProfile);
  return tgProfile;
});

app.post('/api/services/:key/reset-quota', { preHandler: authenticate }, async (req: any) => {
  const key = String(req.params.key || '').replace(/^plugin:/, '');
  serviceQuotaBlockedUntil.delete(key);
  await redis.del(`quota:block:${key}`).catch(() => {});
  writeLog('INFO', 'SETTINGS', `Сброшена блокировка суточной квоты для [${key}]`);
  return { ok: true };
});

// --- PLUGINS CRUD ---
app.get('/api/plugins', { preHandler: authenticate }, async () => {
  const { rows } = await pool.query(`
    SELECT p.*, COUNT(n.id)::int AS nodes_count
    FROM storage_plugins p LEFT JOIN plugin_storage_nodes n ON n.plugin_id = p.id
    GROUP BY p.id ORDER BY p.created_at ASC
  `);
  return rows;
});

app.post('/api/plugins/validate', { preHandler: authenticate }, async (req: any, reply) => {
  try {
    compilePluginCode(String(req.body?.code || ''), String(req.body?.slug || 'test'));
    return { ok: true };
  } catch (e: any) { return reply.code(400).send({ ok: false, error: e.message }); }
});

app.post('/api/plugins', { preHandler: authenticate }, async (req: any, reply) => {
  const { slug, name, badge, color = '#8b5cf6', max_chunk_mb = 16, throttle_ms = 500, settings_json = {}, fields_json = [], code } = req.body || {};
  const cleanSlug = String(slug || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const cleanName = String(name || '').trim();
  const cleanBadge = String(badge || cleanSlug.slice(0, 2)).trim().toUpperCase().slice(0, 4);
  if (!cleanSlug || !cleanName || !code) return reply.code(400).send({ error: 'Заполните slug, название и код сервиса' });
  try { compilePluginCode(String(code), cleanSlug); } catch (e: any) { return reply.code(400).send({ error: `Ошибка кода: ${e.message}` }); }
  const parsedFields = typeof fields_json === 'string' ? safeJsonParse(fields_json, [], 'array') : fields_json;
  const cleanSet = cleanOverrides(settings_json);
  try {
    const { rows } = await pool.query(
      `INSERT INTO storage_plugins (slug, name, badge, color, max_chunk_mb, throttle_ms, settings_json, fields_json, code, is_enabled)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,true) RETURNING *`,
      [cleanSlug, cleanName, cleanBadge, color, Number(cleanSet.max_chunk_mb ?? max_chunk_mb) || 16, Number(cleanSet.throttle_ms ?? throttle_ms) || 0, JSON.stringify(cleanSet), JSON.stringify(parsedFields || []), String(code)]
    );
    await reloadAllNodes();
    writeLog('INFO', 'PLUGIN', `Добавлен сервис "${cleanName}" (${cleanBadge})`);
    return rows[0];
  } catch (e: any) { return reply.code(400).send({ error: e.message }); }
});

app.put('/api/plugins/:id', { preHandler: authenticate }, async (req: any, reply) => {
  const { name, badge, color, max_chunk_mb, throttle_ms, settings_json, fields_json, code } = req.body || {};
  if (code !== undefined) {
    try { compilePluginCode(String(code), req.params.id); } catch (e: any) { return reply.code(400).send({ error: `Ошибка кода: ${e.message}` }); }
  }
  const parsedFields = typeof fields_json === 'string' ? safeJsonParse(fields_json, [], 'array') : fields_json;
  const cleanSet = settings_json !== undefined ? cleanOverrides(settings_json) : undefined;
  const { rows } = await pool.query(
    `UPDATE storage_plugins SET
       name = COALESCE($1, name), badge = COALESCE($2, badge), color = COALESCE($3, color),
       max_chunk_mb = COALESCE($4, max_chunk_mb), throttle_ms = COALESCE($5, throttle_ms),
       settings_json = COALESCE($6::jsonb, settings_json), fields_json = COALESCE($7::jsonb, fields_json),
       code = COALESCE($8, code), updated_at = now()
     WHERE id = $9 RETURNING *`,
    [
      name !== undefined ? String(name).trim() : null,
      badge !== undefined ? String(badge).trim().toUpperCase().slice(0, 4) : null,
      color !== undefined ? String(color) : null,
      cleanSet?.max_chunk_mb ?? (max_chunk_mb !== undefined ? Number(max_chunk_mb) : null),
      cleanSet?.throttle_ms ?? (throttle_ms !== undefined ? Number(throttle_ms) : null),
      cleanSet !== undefined ? JSON.stringify(cleanSet) : null,
      parsedFields !== undefined ? JSON.stringify(parsedFields) : null,
      code !== undefined ? String(code) : null,
      req.params.id,
    ]
  );
  if (!rows[0]) return reply.code(404).send({ error: 'Сервис не найден' });
  await reloadAllNodes();
  writeLog('INFO', 'PLUGIN', `Обновлён сервис "${rows[0].name}"`);
  return rows[0];
});

app.patch('/api/plugins/:id/toggle', { preHandler: authenticate }, async (req: any, reply) => {
  const { rows } = await pool.query('UPDATE storage_plugins SET is_enabled = NOT is_enabled, updated_at = now() WHERE id = $1 RETURNING id, name, is_enabled', [req.params.id]);
  if (!rows[0]) return reply.code(404).send({ error: 'Сервис не найден' });
  await reloadAllNodes();
  writeLog('INFO', 'PLUGIN', `Сервис "${rows[0].name}" ${rows[0].is_enabled ? 'включён' : 'выключен'}`);
  return rows[0];
});

app.delete('/api/plugins/:id', { preHandler: authenticate }, async (req: any, reply) => {
  const cnt = await pool.query('SELECT COUNT(*)::int AS c FROM plugin_chunk_refs WHERE plugin_id = $1', [req.params.id]);
  if (cnt.rows[0].c > 0 && req.query.force !== 'true') {
    return reply.code(400).send({ error: `На нодах этого сервиса ${cnt.rows[0].c} чанков! Сначала выключи сервис или удали файлы.` });
  }
  const { rows } = await pool.query('DELETE FROM storage_plugins WHERE id = $1 RETURNING name', [req.params.id]);
  await reloadAllNodes();
  writeLog('WARN', 'PLUGIN', `Удалён сервис "${rows[0]?.name || req.params.id}"`);
  return { ok: true };
});

app.post('/api/plugins/:id/nodes', { preHandler: authenticate }, async (req: any, reply) => {
  const plugin = (await pool.query('SELECT * FROM storage_plugins WHERE id = $1', [req.params.id])).rows[0];
  if (!plugin) return reply.code(404).send({ error: 'Сервис не найден' });
  const { name, settings_json = {}, skipTest = false } = req.body || {};
  const cleanName = String(name || '').trim();
  if (!cleanName) return reply.code(400).send({ error: 'Укажите название ноды' });
  const cleanSet = cleanOverrides(settings_json);
  const rawConfig: any = req.body?.config;
  const pluginCfg: Record<string, any> = (rawConfig && typeof rawConfig === 'object') ? rawConfig : {};
  const pluginFields: any[] = Array.isArray(plugin.fields_json) ? plugin.fields_json : [];
  const secretSet = new Set(pluginFields.filter((f) => f.type === 'password').map((f) => f.key));
  for (const f of pluginFields) {
    if (secretSet.has(f.key) && (!pluginCfg[f.key] || String(pluginCfg[f.key]).trim() === '')) {
      pluginCfg[f.key] = f.default ?? '';
    }
  }

  const nodeId = crypto.randomUUID();
  let testResult: any = null;
  if (!skipTest) {
    try { testResult = await pluginEngine.testPluginNode(plugin, pluginCfg, cleanSet, nodeId); }
    catch (e: any) {
      writeLog('ERROR', 'NODES', `[${plugin.badge}] Тест "${cleanName}" не прошёл: ${e.message}`);
      return reply.code(400).send({ error: `Проверка не прошла: ${e.message}` });
    }
  }
  const { rows } = await pool.query(
    'INSERT INTO plugin_storage_nodes (id, plugin_id, name, config_enc, settings_json) VALUES ($1,$2,$3,$4,$5::jsonb) RETURNING id, name',
    [nodeId, plugin.id, cleanName, encryptString(JSON.stringify(pluginCfg), MASTER_KEY), JSON.stringify(cleanSet)]
  );
  await reloadAllNodes();
  writeLog('INFO', 'NODES', `Подключена нода "${cleanName}" [${plugin.badge}]`, testResult || undefined);
  return { ...rows[0], testResult, maxUploadMb: plugin.max_chunk_mb };
});

// --- UNIFIED NODES ---
app.get('/api/nodes', { preHandler: authenticate }, async () => {
  const [tgRows, plRows] = await Promise.all([
    pool.query(`SELECT n.id, n.name, n.mode, n.chat_id, n.is_active, n.total_bytes, n.settings_json, n.created_at, COUNT(DISTINCT c.file_id)::int AS files_count FROM tg_storage_nodes n LEFT JOIN file_chunks c ON c.tg_node_id = n.id GROUP BY n.id ORDER BY n.created_at`),
    pool.query(`SELECT n.id, n.plugin_id, n.name, n.is_active, n.total_bytes, n.settings_json, n.created_at, p.slug, p.name AS plugin_name, p.badge, p.color, p.is_enabled AS plugin_enabled, COUNT(DISTINCT r.file_id)::int AS files_count FROM plugin_storage_nodes n JOIN storage_plugins p ON p.id = n.plugin_id LEFT JOIN plugin_chunk_refs r ON r.node_id = n.id GROUP BY n.id, p.id ORDER BY n.created_at`),
  ]);
  const tgLive = tgEngine.getNodesStatus();
  const plLive = pluginEngine.getNodesStatus();

  return [
    ...tgRows.rows.map((r) => ({
      id: r.id, provider: 'tg', mode: r.mode || 'bot_api', name: r.name, is_active: r.is_active,
      settings_json: r.settings_json || {}, meta: `${r.mode || 'bot_api'} • chat: ${r.chat_id}`,
      role: getServiceBalancerPolicy('tg').role,
      only_fallback: getServiceBalancerPolicy('tg').only_fallback,
      total_bytes: Number(r.total_bytes), files_count: r.files_count,
      status: !r.is_active ? 'disabled' : tgLive.find((l) => l.id === r.id)?.status || 'offline',
    })),
    ...plRows.rows.map((r) => ({
      id: r.id, provider: 'plugin', plugin_id: r.plugin_id, plugin_slug: r.slug, badge: r.badge,
      color: r.color || '#8b5cf6', mode: `plugin_${r.slug}`, name: r.name, is_active: r.is_active,
      settings_json: r.settings_json || {},
      role: getServiceBalancerPolicy(r.slug).role,
      only_fallback: getServiceBalancerPolicy(r.slug).only_fallback,
      meta: `${r.plugin_name}${!r.plugin_enabled ? ' • сервис выключен' : ''}`,
      total_bytes: Number(r.total_bytes), files_count: r.files_count,
      status: !r.is_active || !r.plugin_enabled ? 'disabled' : plLive.find((l) => l.id === r.id)?.status || 'offline',
    })),
  ];
});

app.get('/api/nodes/:provider/:id', { preHandler: authenticate }, async (req: any, reply) => {
  const { provider, id } = req.params;
  if (provider === 'tg') {
    const { rows } = await pool.query('SELECT id, name, mode, chat_id, api_id_override, api_hash_override, is_active, settings_json, (bot_token_enc IS NOT NULL) AS has_token, (session_enc IS NOT NULL) AS has_session FROM tg_storage_nodes WHERE id = $1', [id]);
    if (!rows[0]) return reply.code(404).send({ error: 'Нода не найдена' });
    return { provider: 'tg', ...rows[0], settings_json: rows[0].settings_json || {} };
  }
  const { rows } = await pool.query(
    `SELECT n.id, n.plugin_id, n.name, n.config_enc, n.is_active, n.settings_json,
            p.name AS plugin_name, p.slug, p.badge, p.color, p.fields_json
     FROM plugin_storage_nodes n JOIN storage_plugins p ON p.id = n.plugin_id WHERE n.id = $1`,
    [id]
  );
  if (!rows[0]) return reply.code(404).send({ error: 'Нода не найдена' });
  const rawCfg: Record<string, any> = safeJsonParse(decryptString(rows[0].config_enc, MASTER_KEY), {}, 'object') || {};
  const fields: any[] = Array.isArray(rows[0].fields_json) ? rows[0].fields_json : [];
  const safeCfg: Record<string, any> = {};
  const secretKeys: string[] = [];
  for (const f of fields) {
    if (f.type === 'password') { secretKeys.push(f.key); safeCfg[f.key] = ''; }
    else safeCfg[f.key] = rawCfg[f.key] ?? f.default ?? '';
  }
  return {
    provider: 'plugin', id: rows[0].id, plugin_id: rows[0].plugin_id,
    plugin_name: rows[0].plugin_name, badge: rows[0].badge, color: rows[0].color,
    fields_json: fields, name: rows[0].name, is_active: rows[0].is_active,
    config: safeCfg, secret_keys: secretKeys, settings_json: rows[0].settings_json || {},
  };
});

app.put('/api/nodes/:provider/:id', { preHandler: authenticate }, async (req: any, reply) => {
  const { provider, id } = req.params;
  const body = req.body || {};
  const settingsJson = JSON.stringify(cleanOverrides(body.settings_json));
  const verify = body.verify !== false;

  try {
    if (provider === 'tg') {
      const cur = (await pool.query('SELECT * FROM tg_storage_nodes WHERE id = $1', [id])).rows[0];
      if (!cur) return reply.code(404).send({ error: 'Нода не найдена' });
      const newToken = String(body.token || '').trim();
      const apiId = body.api_id_override !== undefined && body.api_id_override !== '' ? Number(body.api_id_override) : cur.api_id_override;
      const apiHash = body.api_hash_override !== undefined && body.api_hash_override !== '' ? String(body.api_hash_override).trim() : cur.api_hash_override;
      await pool.query(
        'UPDATE tg_storage_nodes SET name=$1, chat_id=$2, bot_token_enc=$3, api_id_override=$4, api_hash_override=$5, is_active=$6, settings_json=$7::jsonb WHERE id=$8',
        [String(body.name ?? cur.name).trim(), String(body.chat_id ?? cur.chat_id).trim(), newToken ? encryptString(newToken, MASTER_KEY) : cur.bot_token_enc, apiId, apiHash, body.is_active ?? cur.is_active, settingsJson, id]
      );
    } else {
      const cur = (await pool.query('SELECT * FROM plugin_storage_nodes WHERE id = $1', [id])).rows[0];
      if (!cur) return reply.code(404).send({ error: 'Нода не найдена' });
      const plugin = (await pool.query('SELECT * FROM storage_plugins WHERE id = $1', [cur.plugin_id])).rows[0];
      const oldCfg = safeJsonParse(decryptString(cur.config_enc, MASTER_KEY), {}, 'object');
      const mergedCfg: Record<string, any> = { ...oldCfg };
      const fields: any[] = Array.isArray(plugin?.fields_json) ? plugin.fields_json : [];
      const secretSet = new Set(fields.filter((f) => f.type === 'password').map((f) => f.key));
      for (const [k, v] of Object.entries(body.config || {})) {
        if (secretSet.has(k) && (!v || String(v).trim() === '')) continue;
        mergedCfg[k] = v;
      }
      await redis.del(`mxoauth:${id}`).catch(() => {});
      if (verify && plugin) await pluginEngine.testPluginNode(plugin, mergedCfg, cleanOverrides(body.settings_json), id);
      await pool.query(
        'UPDATE plugin_storage_nodes SET name=$1, config_enc=$2, is_active=$3, settings_json=$4::jsonb WHERE id=$5',
        [String(body.name ?? cur.name).trim(), encryptString(JSON.stringify(mergedCfg), MASTER_KEY), body.is_active ?? cur.is_active, settingsJson, id]
      );
      pluginEngine.clearCooldown(id);
    }
    await reloadAllNodes();
    writeLog('INFO', 'NODES', `Обновлена нода [${provider}] ${body.name || id}`);
    return { ok: true };
  } catch (e: any) {
    writeLog('ERROR', 'NODES', `Ошибка обновления ноды ${id}: ${e.message}`);
    return reply.code(400).send({ error: e.message });
  }
});

app.post('/api/nodes/:provider/:id/test', { preHandler: authenticate }, async (req: any, reply) => {
  const { provider, id } = req.params;
  const t0 = Date.now();
  try {
    if (provider === 'tg') {
      return { ok: true, durationMs: Date.now() - t0, details: { info: 'Telegram MTProto проверяется статусом Online' } };
    }
    const r = (await pool.query('SELECT n.*, p.slug, p.code, p.badge, p.name AS pname, p.max_chunk_mb, p.throttle_ms, p.settings_json AS pset, p.fields_json, p.is_enabled FROM plugin_storage_nodes n JOIN storage_plugins p ON p.id = n.plugin_id WHERE n.id = $1', [id])).rows[0];
    if (!r) return reply.code(404).send({ error: 'Нода не найдена' });
    const pluginObj = { id: r.plugin_id, slug: r.slug, name: r.pname, badge: r.badge, color: '', max_chunk_mb: r.max_chunk_mb, throttle_ms: r.throttle_ms, settings_json: cleanOverrides(r.pset), fields_json: r.fields_json, code: r.code, is_enabled: r.is_enabled };
    const cfg = safeJsonParse(decryptString(r.config_enc, MASTER_KEY), {}, 'object');
    const details = await pluginEngine.testPluginNode(pluginObj, cfg, cleanOverrides(r.settings_json), id);
    return { ok: true, durationMs: Date.now() - t0, details };
  } catch (e: any) {
    writeLog('WARN', 'NODES', `Healthcheck провален [${id}]: ${e.message}`);
    return reply.code(400).send({ ok: false, durationMs: Date.now() - t0, error: e.message });
  }
});

app.post('/api/nodes/:provider/:id/reset-cooldown', { preHandler: authenticate }, async (req: any) => {
  if (req.params.provider !== 'tg') pluginEngine.clearCooldown(req.params.id);
  nodeErrorStreak.set(req.params.id, 0);
  await reloadAllNodes();
  writeLog('INFO', 'NODES', `Сброшен cooldown на ноде ${req.params.id}`);
  return { ok: true };
});

app.get('/api/nodes/:provider/:id/files', { preHandler: authenticate }, async (req: any) => {
  if (req.params.provider === 'tg') {
    const { rows } = await pool.query(
      `SELECT v.id, v.name, v.mime_type, v.size_bytes, v.total_chunks, v.status, v.deleted_at, v.created_at,
         COUNT(c.id)::int AS chunks_on_node, COALESCE(SUM(c.size_bytes), 0)::bigint AS bytes_on_node
       FROM vfs_nodes v JOIN file_chunks c ON c.file_id = v.id
       WHERE v.user_id = $1 AND c.tg_node_id = $2 GROUP BY v.id ORDER BY v.created_at DESC`,
      [req.user.id, req.params.id]
    );
    return rows.map((r) => ({ ...r, size_bytes: Number(r.size_bytes), bytes_on_node: Number(r.bytes_on_node) }));
  }
  const { rows } = await pool.query(
    `SELECT v.id, v.name, v.mime_type, v.size_bytes, v.total_chunks, v.status, v.deleted_at, v.created_at,
       COUNT(r.id)::int AS chunks_on_node, COALESCE(SUM(r.size_bytes), 0)::bigint AS bytes_on_node
     FROM vfs_nodes v JOIN plugin_chunk_refs r ON r.file_id = v.id
     WHERE v.user_id = $1 AND r.node_id = $2 GROUP BY v.id ORDER BY v.created_at DESC`,
    [req.user.id, req.params.id]
  );
  return rows.map((r) => ({ ...r, size_bytes: Number(r.size_bytes), bytes_on_node: Number(r.bytes_on_node) }));
});

app.patch('/api/nodes/:provider/:id/toggle', { preHandler: authenticate }, async (req: any, reply) => {
  const table = req.params.provider === 'tg' ? 'tg_storage_nodes' : 'plugin_storage_nodes';
  const { rows } = await pool.query(`UPDATE ${table} SET is_active = NOT is_active WHERE id = $1 RETURNING name, is_active`, [req.params.id]);
  if (!rows[0]) return reply.code(404).send({ error: 'Нода не найдена' });
  await reloadAllNodes();
  return rows[0];
});

app.delete('/api/nodes/:provider/:id', { preHandler: authenticate }, async (req: any, reply) => {
  if (req.params.provider === 'tg') {
    const cnt = await pool.query('SELECT COUNT(*)::int AS cnt FROM file_chunks WHERE tg_node_id = $1', [req.params.id]);
    if (cnt.rows[0].cnt > 0 && req.query.force !== 'true') {
      return reply.code(400).send({ error: `На этой ноде ${cnt.rows[0].cnt} чанков! Поставьте ноду на паузу.` });
    }
    await pool.query('UPDATE file_chunks SET tg_node_id = NULL WHERE tg_node_id = $1', [req.params.id]);
    await pool.query('DELETE FROM tg_storage_nodes WHERE id = $1', [req.params.id]);
  } else {
    const cnt = await pool.query('SELECT COUNT(*)::int AS cnt FROM plugin_chunk_refs WHERE node_id = $1', [req.params.id]);
    if (cnt.rows[0].cnt > 0 && req.query.force !== 'true') {
      return reply.code(400).send({ error: `На этой ноде ${cnt.rows[0].cnt} чанков! Поставьте ноду на паузу.` });
    }
    await pool.query('DELETE FROM plugin_storage_nodes WHERE id = $1', [req.params.id]);
  }
  await reloadAllNodes();
  return { ok: true };
});

app.post('/api/tg-nodes', { preHandler: authenticate }, async (req: any, reply) => {
  const { name, mode = 'bot_api', chatId, token, apiId, apiHash } = req.body || {};
  if (!name || !chatId || !token) return reply.code(400).send({ error: 'Заполните все поля' });
  try {
    const res = await tgEngine.testAndCreateBotSession(mode, String(token).trim(), String(chatId).trim(), apiId ? Number(apiId) : undefined, apiHash ? String(apiHash).trim() : undefined);
    const { rows } = await pool.query(
      'INSERT INTO tg_storage_nodes (name, mode, chat_id, bot_token_enc, session_enc, api_id_override, api_hash_override) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, name',
      [name, mode, String(chatId).trim(), encryptString(String(token).trim(), MASTER_KEY), res.session ? encryptString(res.session, MASTER_KEY) : null, apiId ? Number(apiId) : null, apiHash || null]
    );
    await reloadAllNodes();
    return rows[0];
  } catch (e: any) { return reply.code(400).send({ error: e.message }); }
});

app.post('/api/tg-accounts/start', { preHandler: authenticate }, async (req: any, reply) => {
  try { return await tgEngine.startUserAuth(req.body.name, req.body.phone, req.body.chatId || 'me', req.body.apiId ? Number(req.body.apiId) : undefined, req.body.apiHash || undefined); }
  catch (e: any) { return reply.code(400).send({ error: e.message }); }
});

app.post('/api/tg-accounts/verify', { preHandler: authenticate }, async (req: any, reply) => {
  try {
    const res = await tgEngine.verifyUserAuth(req.body.authId, req.body.code, req.body.password);
    if (res.status === 'done' && res.session) {
      await pool.query(
        `INSERT INTO tg_storage_nodes (name, mode, chat_id, session_enc, api_id_override, api_hash_override) VALUES ($1,'mtproto_user',$2,$3,$4,$5)`,
        [res.name, res.chatId, encryptString(res.session, MASTER_KEY), res.apiId, res.apiHash]
      );
      await reloadAllNodes();
    }
    return { status: res.status };
  } catch (e: any) { return reply.code(400).send({ error: e.message }); }
});

// --- РЕГИСТРАЦИЯ ДОПОЛНИТЕЛЬНЫХ МАРШРУТОВ ---
registerServerPart2(app);
registerServerPart3(app);
registerServerPart4(app);

export { app };

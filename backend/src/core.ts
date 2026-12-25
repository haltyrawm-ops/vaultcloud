import crypto from 'crypto';

export type LogLevel = 'INFO' | 'WARN' | 'ERROR';
export type LogFn = (level: LogLevel, category: string, message: string, meta?: Record<string, any>) => void;

export interface RuntimeConfig {
  chunk_size_mb: number;
  max_concurrency: number;
  client_concurrency: number;
  max_retries: number;
  request_timeout_sec: number;
  prefetch_chunks: number;
  download_mode: 'assembled' | 'stream';
  download_concurrency: number;
  assembled_ttl_min: number;
  default_policy: string;
  tg_api_url: string;
  tg_api_id: number;
  tg_api_hash: string;
  tg_mtproto_workers: number;
  tg_throttle_ms: number;
  tg_cooldown_sec: number;
  vk_throttle_ms: number;
  vk_cooldown_sec: number;
  vk_batch_size: number;
  mx_throttle_ms: number;
  mx_cooldown_sec: number;
  cache_chunk_ttl_sec: number;
  cache_url_ttl_sec: number;
  allow_registration: boolean;
  session_ttl_hours: number;
  log_retention_limit: number;
  log_chunk_details: boolean;
}

export const DEFAULT_CONFIG: RuntimeConfig = {
  chunk_size_mb: 16,
  max_concurrency: 6,
  client_concurrency: 3,
  max_retries: 4,
  request_timeout_sec: 120,
  prefetch_chunks: 2,
  download_mode: 'assembled',
  download_concurrency: 4,
  assembled_ttl_min: 10,
  default_policy: 'raid1',
  tg_api_url: 'https://api.telegram.org',
  tg_api_id: 0,
  tg_api_hash: '',
  tg_mtproto_workers: 4,
  tg_throttle_ms: 250,
  tg_cooldown_sec: 5,
  vk_throttle_ms: 90,
  vk_cooldown_sec: 4,
  vk_batch_size: 10,
  mx_throttle_ms: 250,
  mx_cooldown_sec: 5,
  cache_chunk_ttl_sec: 300,
  cache_url_ttl_sec: 600,
  allow_registration: true,
  session_ttl_hours: 168,
  log_retention_limit: 2000,
  log_chunk_details: true,
};

export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  maxRetries: number,
  onRetry?: (attempt: number, err: any, delayMs: number) => void
): Promise<T> {
  const attempts = Math.max(1, maxRetries);
  let lastErr: any;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err: any) {
      lastErr = err;
      if (err?.noRetry || attempt === attempts) throw err;
      // exponential backoff + full jitter, чтобы параллельные ретраи не шли синхронным штормом
      const baseMs = Math.min(15000, 1000 * Math.pow(2, attempt - 1));
      const delayMs = Math.round(baseMs * (0.5 + Math.random() * 0.5));
      onRetry?.(attempt, err, delayMs);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

export function deriveKey(secret: string): Buffer {
  return crypto.createHash('sha256').update(secret).digest();
}

// --- БЕЗОПАСНЫЙ JSON.PARSE ---
// Битый/невалидный JSON не должен ронять сервер: возвращаем fallback (null по умолчанию)
// и опционально валидируем тип результата (объект/массив), чтобы не получить "null.foo".
export function safeJsonParse<T = any>(raw: unknown, fallback: T, expectType?: 'object' | 'array'): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fallback;
  }
  if (parsed === null || parsed === undefined) return fallback;
  if (expectType === 'object' && (typeof parsed !== 'object' || Array.isArray(parsed))) return fallback;
  if (expectType === 'array' && !Array.isArray(parsed)) return fallback;
  return parsed as T;
}

export function encryptString(plain: string, masterKey: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', masterKey, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${enc.toString('hex')}`;
}

export function decryptString(payload: string, masterKey: Buffer): string {
  const [ivHex, tagHex, encHex] = payload.split(':');
  const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return Buffer.concat([decipher.update(Buffer.from(encHex, 'hex')), decipher.final()]).toString('utf8');
}

export function encryptBuffer(plain: Buffer, dek: Buffer) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', dek, iv);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { encrypted, ivHex: iv.toString('hex'), authTagHex: cipher.getAuthTag().toString('hex') };
}

export function decryptBuffer(encrypted: Buffer, dek: Buffer, ivHex: string, authTagHex: string): Buffer {
  const decipher = crypto.createDecipheriv('aes-256-gcm', dek, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
  return Buffer.concat([decipher.update(encrypted), decipher.final()]);
}

export const cryptoHelper = { encryptBuffer, decryptBuffer };

// --- PASSWORD HASHING (scrypt, async, per-user salt) ---
// Новый формат: scrypt$<saltHex>$<hashHex>. Legacy-формат: hex(scryptSync(pw, 'vault_salt_v1', 64)) —
// старые хэши не мигрируются, а проверяются лениво при логине (verifyPasswordHash) и
// переписываются на новый формат при успешном входе.
const SCRYPT_KEYLEN = 64;
const LEGACY_SALT = 'vault_salt_v1';

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const hash = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, SCRYPT_KEYLEN, (err, key) => (err ? reject(err) : resolve(key)));
  });
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export async function verifyPasswordHash(password: string, stored: string): Promise<boolean> {
  if (stored.startsWith('scrypt$')) {
    const parts = stored.split('$');
    if (parts.length !== 3) return false;
    const salt = Buffer.from(parts[1], 'hex');
    const expected = Buffer.from(parts[2], 'hex');
    const actual = await new Promise<Buffer>((resolve, reject) => {
      crypto.scrypt(password, salt, expected.length, (err, key) => (err ? reject(err) : resolve(key)));
    });
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  }
  // legacy: hex(scryptSync(password, 'vault_salt_v1', 64)) — проверяем асинхронно, без блокировки event loop
  if (stored.length !== SCRYPT_KEYLEN * 2) return false;
  const legacy = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, LEGACY_SALT, SCRYPT_KEYLEN, (err, key) => (err ? reject(err) : resolve(key)));
  });
  try {
    return crypto.timingSafeEqual(legacy, Buffer.from(stored, 'hex'));
  } catch {
    return false;
  }
}
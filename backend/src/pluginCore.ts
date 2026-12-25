import crypto from 'crypto';
import vm from 'vm';
import Redis from 'ioredis';
import { LogFn, RuntimeConfig, withRetry } from './core';
import { NodeOverrides, ServiceProfile, cleanOverrides, resolveEffectiveProfile } from './nodeSettings';

export interface PluginFieldDef {
  key: string;
  label: string;
  type: 'text' | 'password' | 'number' | 'select';
  placeholder?: string;
  required?: boolean;
  default?: string;
  options?: Array<{ label: string; value: string }>;
}

export interface StoragePluginRecord {
  id: string;
  slug: string;
  name: string;
  badge: string;
  color: string;
  max_chunk_mb: number;
  throttle_ms: number;
  settings_json: NodeOverrides;
  fields_json: PluginFieldDef[];
  code: string;
  is_enabled: boolean;
}

export interface PluginNodeRecord {
  id: string;
  pluginId: string;
  name: string;
  config: Record<string, any>;
  settings: NodeOverrides;
  isActive: boolean;
  cooldownUntil?: number;
}

export interface FinalizeItem {
  refId: string;
  chunkIndex: number;
  meta: Record<string, any>;
}

interface PluginAdapter {
  test?: (node: Record<string, any>, ctx: PluginContext) => Promise<any>;
  upload: (buf: Buffer, chunkIndex: number, node: Record<string, any>, ctx: PluginContext) => Promise<Record<string, any>>;
  finalize?: (items: FinalizeItem[], node: Record<string, any>, ctx: PluginContext) => Promise<void>;
  download: (meta: Record<string, any>, node: Record<string, any>, ctx: PluginContext) => Promise<any>;
  remove?: (meta: Record<string, any>, node: Record<string, any>, ctx: PluginContext) => Promise<any>;
  removeBatch?: (items: Array<{ refId: string; meta: Record<string, any> }>, node: Record<string, any>, ctx: PluginContext) => Promise<void>;
}

interface PluginContext {
  nodeId: string;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  assertOk: (res: Response, label?: string) => Promise<string>;
  multipart: (fieldName: string, filename: string, buf: Buffer, contentType?: string) => { body: BodyInit; headers: Record<string, string> };
  saveMeta: (refId: string, meta: Record<string, any>) => Promise<void>;
  updateNodeConfig: (patch: Record<string, any>) => Promise<void>;
  uuid: () => string;
  sleep: (ms: number) => Promise<void>;
  log: (level: 'INFO' | 'WARN' | 'ERROR', msg: string, meta?: Record<string, any>) => void;
  redis: {
    get: (key: string) => Promise<string | null>;
    set: (key: string, val: string, ttlSec?: number) => Promise<void>;
    del: (key: string) => Promise<void>;
  };
  config: RuntimeConfig;
  crypto: typeof crypto;
}

export interface PluginChunkMeta {
  pluginId: string;
  nodeId: string;
  meta: Record<string, any>;
}

interface CryptoHelper {
  decryptBuffer(encrypted: Buffer, dek: Buffer, ivHex: string, authTagHex: string): Buffer;
}

function toBufferSafe(data: any): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer || Object.prototype.toString.call(data) === '[object ArrayBuffer]') {
    return Buffer.from(data);
  }
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  if (typeof data === 'string') return Buffer.from(data);
  throw new Error('download() должен вернуть Buffer / Uint8Array / ArrayBuffer');
}

export function compilePluginCode(code: string, slug = 'plugin'): PluginAdapter {
  const sandbox = {
    fetch, FormData, Blob, Headers, URL, URLSearchParams,
    Buffer, Uint8Array, ArrayBuffer, TextEncoder, TextDecoder, AbortSignal,
    crypto, setTimeout, clearTimeout, JSON, Math, Date, console,
    encodeURIComponent, decodeURIComponent,
  };
  const script = new vm.Script(`(function() {\n"use strict";\n${code}\n})()`, { filename: `service_${slug}.js` });
  const adapter = script.runInNewContext(sandbox, { timeout: 3000 });
  if (!adapter || typeof adapter !== 'object') throw new Error('Код должен вернуть return { test, upload, download, remove }');
  if (typeof adapter.upload !== 'function') throw new Error('Отсутствует метод upload(buf, chunkIndex, node, ctx)');
  if (typeof adapter.download !== 'function') throw new Error('Отсутствует метод download(meta, node, ctx)');
  return adapter as PluginAdapter;
}

export const STARTER_PLUGINS: Array<Omit<StoragePluginRecord, 'id' | 'is_enabled'>> = [
  {
    slug: 'vk',
    name: 'VK (группы)',
    badge: 'VK',
    color: '#0077FF',
    max_chunk_mb: 16,
    throttle_ms: 350,
    settings_json: { throttle_ms: 350, cooldown_sec: 4, max_retries: 8, timeout_sec: 120, max_chunk_mb: 16 },
    fields_json: [
      { key: 'groupId', label: 'ID сообщества (число, без минуса; 0 = user token)', type: 'number', placeholder: '123456789', required: true },
      { key: 'peerId', label: 'Peer ID (ваш user_id)', type: 'number', placeholder: '123456789', required: true },
      { key: 'token', label: 'Токен сообщества (vk1.a...)', type: 'password', placeholder: 'vk1.a...', required: true },
      { key: 'batchSize', label: 'Чанков в одном сообщении (1–10)', type: 'number', default: '10', placeholder: '10' },
    ],
    code: `// VK Группа с батчингом (до 10 чанков в 1 сообщении) + явный Content-Length.
const VK = 'https://api.vk.com/method';
const V = '5.199';
const isGroup = (n) => Number(n.groupId) > 0 && Number(n.peerId) !== 0;

async function callVk(token, method, params, ctx, attempt = 0) {
  const body = new URLSearchParams({
    ...Object.fromEntries(Object.entries(params || {}).map(([k, v]) => [k, String(v)])),
    access_token: String(token || '').trim(),
    v: V,
  });
  const res = await ctx.fetch(VK + '/' + method, { method: 'POST', body });
  const data = await res.json();
  if (data.error) {
    const code = data.error.error_code;
    if ((code === 6 || code === 9) && attempt < 4) {
      await ctx.sleep(2000);
      return callVk(token, method, params, ctx, attempt + 1);
    }
    const err = new Error('VK API [' + code + '] (' + method + '): ' + data.error.error_msg);
    if (code === 3 || code === 5 || code === 14 || code === 27 || code === 28) err.noRetry = true;
    throw err;
  }
  return data.response;
}

return {
  async test(node, ctx) {
    if (isGroup(node)) {
      const r = await callVk(node.token, 'groups.getById', {}, ctx);
      const g = Array.isArray(r) ? r[0] : (r && r.groups && r.groups[0]);
      await callVk(node.token, 'docs.getMessagesUploadServer', { type: 'doc', peer_id: Number(node.peerId) }, ctx);
      return { ok: true, groupId: g && g.id, groupName: g && g.name, batchSize: Math.min(10, Math.max(1, Number(node.batchSize || 10))) };
    }
    const u = await callVk(node.token, 'users.get', {}, ctx);
    return { ok: true, userId: u && u[0] && u[0].id };
  },

  async upload(buf, chunkIndex, node, ctx) {
    const group = isGroup(node);
    const srv = group
      ? await callVk(node.token, 'docs.getMessagesUploadServer', { type: 'doc', peer_id: Number(node.peerId) }, ctx)
      : await callVk(node.token, 'docs.getWallUploadServer', {}, ctx);

    const fname = ctx.uuid() + '.dat';
    const mp = ctx.multipart('file', fname, buf, 'application/octet-stream');
    let host = 'pu.vk.com';
    try { const u = new URL(srv.upload_url); host = u.host + u.pathname.split('/').slice(0, 2).join('/'); } catch {}

    const upRes = await ctx.fetch(srv.upload_url, { method: 'POST', headers: mp.headers, body: mp.body });
    const upText = await upRes.text();
    let upJson;
    try { upJson = JSON.parse(upText); }
    catch {
      const e = new Error('VK multipart failed [' + host + '] (HTTP ' + upRes.status + '): ' + upText.slice(0, 90));
      e.isFlake = true;
      throw e;
    }
    if (!upJson.file) {
      const e = new Error('VK multipart failed [' + host + ']: ' + JSON.stringify(upJson));
      e.isFlake = true;
      throw e;
    }

    const saved = await callVk(node.token, 'docs.save', { file: upJson.file, title: fname }, ctx);
    const doc = saved && (saved.doc || (Array.isArray(saved) ? saved[0] : null));
    if (!doc || !doc.id) throw new Error('VK docs.save не вернул документ');

    if (doc.url) await ctx.redis.set('vkurl:' + doc.owner_id + ':' + doc.id, doc.url, ctx.config.cache_url_ttl_sec || 600);

    let convMsgId = 0;
    const bs = Math.min(10, Math.max(1, Number(node.batchSize || 10)));
    if (group && bs === 1) {
      const att = 'doc' + doc.owner_id + '_' + doc.id + (doc.access_key ? '_' + doc.access_key : '');
      const resp = await callVk(node.token, 'messages.send', {
        peer_ids: String(node.peerId),
        random_id: ctx.crypto.randomInt(1, 2147483647),
        attachment: att,
        message: '',
      }, ctx);
      convMsgId = Number(resp && resp[0] && resp[0].conversation_message_id || 0);
      if (!convMsgId) throw new Error('VK messages.send не вернул conversation_message_id');
    }

    return { ownerId: Number(doc.owner_id), docId: Number(doc.id), accessKey: doc.access_key || '', convMsgId };
  },

  async finalize(items, node, ctx) {
    if (!isGroup(node)) return;
    const pending = items
      .filter((it) => !(Number(it.meta && it.meta.convMsgId) > 0))
      .sort((a, b) => a.chunkIndex - b.chunkIndex);
    if (!pending.length) return;

    const bs = Math.min(10, Math.max(1, Number(node.batchSize || 10)));
    for (let i = 0; i < pending.length; i += bs) {
      const batch = pending.slice(i, i + bs);
      const attachment = batch
        .map((it) => 'doc' + it.meta.ownerId + '_' + it.meta.docId + (it.meta.accessKey ? '_' + it.meta.accessKey : ''))
        .join(',');

      let resp = null;
      for (let t = 1; t <= 4; t++) {
        try {
          resp = await callVk(node.token, 'messages.send', {
            peer_ids: String(node.peerId),
            random_id: ctx.crypto.randomInt(1, 2147483647),
            attachment,
            message: '',
          }, ctx);
          break;
        } catch (err) {
          if (t === 4 || err.noRetry) throw err;
          await ctx.sleep(t * 1500);
        }
      }

      const convMsgId = Number(resp && resp[0] && resp[0].conversation_message_id || 0);
      if (!convMsgId) throw new Error('VK не вернул conversation_message_id при закреплении батча');

      for (const it of batch) {
        it.meta.convMsgId = convMsgId;
        await ctx.saveMeta(it.refId, it.meta);
      }
      ctx.log('INFO', 'Закреплен батч из ' + batch.length + ' чанков (msg #' + convMsgId + ')');
      if (i + bs < pending.length) await ctx.sleep(100);
    }
  },

  async download(meta, node, ctx) {
    const cacheKey = 'vkurl:' + meta.ownerId + ':' + meta.docId;
    let url = await ctx.redis.get(cacheKey);
    let res = url ? await ctx.fetch(url) : null;
    if (!res || !res.ok) {
      await ctx.redis.del(cacheKey);
      if (isGroup(node) && Number(meta.convMsgId) > 0) {
        const m = await callVk(node.token, 'messages.getByConversationMessageId', {
          peer_id: Number(node.peerId),
          conversation_message_ids: Number(meta.convMsgId),
        }, ctx);
        const atts = (m && m.items && m.items[0] && m.items[0].attachments) || [];
        for (const a of atts) {
          if (a.type === 'doc' && a.doc && a.doc.url) {
            await ctx.redis.set('vkurl:' + a.doc.owner_id + ':' + a.doc.id, a.doc.url, ctx.config.cache_url_ttl_sec || 600);
            if (Number(a.doc.id) === Number(meta.docId)) url = a.doc.url;
          }
        }
      } else {
        const ref = meta.ownerId + '_' + meta.docId + (meta.accessKey ? '_' + meta.accessKey : '');
        const docs = await callVk(node.token, 'docs.getById', { docs: ref }, ctx);
        const d = Array.isArray(docs) ? docs[0] : (docs && docs.items && docs.items[0]);
        url = d && d.url;
        if (url) await ctx.redis.set(cacheKey, url, ctx.config.cache_url_ttl_sec || 600);
      }
      if (!url) throw new Error('VK URL не найден для doc' + meta.ownerId + '_' + meta.docId);
      res = await ctx.fetch(url);
    }
    if (!res.ok) { await ctx.redis.del(cacheKey); throw new Error('VK download HTTP ' + res.status); }
    return Buffer.from(await res.arrayBuffer());
  },

  async removeBatch(items, node, ctx) {
    const cmids = new Set();
    for (const it of items) {
      const m = it.meta || {};
      await ctx.redis.del('vkurl:' + m.ownerId + ':' + m.docId);
      try { await callVk(node.token, 'docs.delete', { owner_id: m.ownerId, doc_id: m.docId }, ctx); } catch {}
      if (Number(m.convMsgId) > 0) cmids.add(Number(m.convMsgId));
    }
    if (isGroup(node) && cmids.size > 0) {
      const arr = Array.from(cmids);
      for (let i = 0; i < arr.length; i += 100) {
        const batch = arr.slice(i, i + 100);
        try {
          await callVk(node.token, 'messages.delete', {
            peer_id: Number(node.peerId),
            cmids: batch.join(','),
            delete_for_all: 1,
          }, ctx);
          ctx.log('INFO', 'Удалено ' + batch.length + ' сообщений с батчами чанков');
        } catch {}
      }
    }
  },
};`,
  },
  {
    slug: 'stoat',
    name: 'Stoat (Revolt)',
    badge: 'ST',
    color: '#4f46e5',
    max_chunk_mb: 18,
    throttle_ms: 1050,
    settings_json: { throttle_ms: 1050, cooldown_sec: 5, max_retries: 4, timeout_sec: 120, max_chunk_mb: 18 },
    fields_json: [
      { key: 'apiUrl', label: 'API URL', type: 'text', default: 'https://stoat.chat/api', required: true },
      { key: 'tokenType', label: 'Тип токена', type: 'select', default: 'bot', options: [{ label: 'Bot Token', value: 'bot' }, { label: 'Session Token', value: 'session' }] },
      { key: 'token', label: 'Токен', type: 'password', placeholder: 'X-Bot-Token / X-Session-Token', required: true },
      { key: 'channelId', label: 'Channel ID', type: 'text', placeholder: '01J...', required: true },
      { key: 'autumnUrl', label: 'Autumn CDN URL (необяз., авто)', type: 'text', placeholder: 'https://cdn.stoatusercontent.com' },
    ],
    code: `const norm = (u, fb) => { let s = String(u || fb).trim().replace(/\\/+$/, ''); return /^https?:\\/\\//i.test(s) ? s : 'https://' + s; };
const hdr = (n) => (n.tokenType === 'session' ? { 'X-Session-Token': String(n.token).trim() } : { 'X-Bot-Token': String(n.token).trim() });

async function getAutumn(node, ctx) {
  if (node.autumnUrl) return norm(node.autumnUrl, 'https://cdn.stoatusercontent.com');
  const api = norm(node.apiUrl, 'https://stoat.chat/api');
  const cached = await ctx.redis.get('stautumn:' + api);
  if (cached) return cached;
  const r = await ctx.fetch(api + '/');
  const j = JSON.parse(await ctx.assertOk(r, 'Stoat root'));
  const a = norm(j && j.features && j.features.autumn && j.features.autumn.url, 'https://cdn.stoatusercontent.com');
  await ctx.redis.set('stautumn:' + api, a, 3600);
  return a;
}

async function reqRL(url, init, ctx, attempt = 0) {
  const res = await ctx.fetch(url, init);
  if (res.status === 429 && attempt < 4) {
    let ms = 2000;
    const h = res.headers.get('x-ratelimit-reset-after');
    if (h && Number(h) > 0) ms = Number(h);
    try { const b = await res.json(); if (b && b.retry_after) ms = Number(b.retry_after); } catch {}
    await ctx.sleep(Math.min(15000, Math.max(400, ms + 150)));
    return reqRL(url, init, ctx, attempt + 1);
  }
  return res;
}

return {
  async test(node, ctx) {
    const api = norm(node.apiUrl, 'https://stoat.chat/api');
    const autumnUrl = await getAutumn(node, ctx);
    const me = JSON.parse(await ctx.assertOk(await ctx.fetch(api + '/users/@me', { headers: hdr(node) }), 'Stoat users/@me'));
    const ch = JSON.parse(await ctx.assertOk(await ctx.fetch(api + '/channels/' + encodeURIComponent(node.channelId), { headers: hdr(node) }), 'Stoat channel'));
    return { ok: true, user: me.username, channel: ch.name, autumnUrl };
  },
  async upload(buf, chunkIndex, node, ctx) {
    const api = norm(node.apiUrl, 'https://stoat.chat/api');
    const autumn = await getAutumn(node, ctx);
    const mp = ctx.multipart('file', ctx.uuid() + '.dat', buf, 'application/octet-stream');
    const up = await reqRL(autumn + '/attachments', { method: 'POST', headers: { ...hdr(node), ...mp.headers }, body: mp.body }, ctx);
    const uj = JSON.parse(await ctx.assertOk(up, 'Stoat Autumn'));
    if (!uj.id) throw new Error('Autumn не вернул id');
    const msgRes = await reqRL(api + '/channels/' + encodeURIComponent(node.channelId) + '/messages', {
      method: 'POST', headers: { ...hdr(node), 'Content-Type': 'application/json' },
      body: JSON.stringify({ attachments: [uj.id] }),
    }, ctx);
    const mj = JSON.parse(await ctx.assertOk(msgRes, 'Stoat sendMessage'));
    return { fileId: String(uj.id), messageId: String(mj._id), autumnUrl: autumn };
  },
  async download(meta, node, ctx) {
    const autumn = meta.autumnUrl ? norm(meta.autumnUrl, 'https://cdn.stoatusercontent.com') : await getAutumn(node, ctx);
    const url = autumn + '/attachments/' + encodeURIComponent(meta.fileId);
    let res = await ctx.fetch(url);
    if (res.status === 401 || res.status === 403) res = await ctx.fetch(url, { headers: hdr(node) });
    if (!res.ok) throw new Error('Stoat download HTTP ' + res.status);
    return Buffer.from(await res.arrayBuffer());
  },
  async remove(meta, node, ctx) {
    if (!meta.messageId) return;
    const api = norm(node.apiUrl, 'https://stoat.chat/api');
    await reqRL(api + '/channels/' + encodeURIComponent(node.channelId) + '/messages/' + encodeURIComponent(meta.messageId), { method: 'DELETE', headers: hdr(node) }, ctx);
  },
};`,
  },
  {
    slug: 'matrix',
    name: 'Matrix',
    badge: 'MX',
    color: '#0d9488',
    max_chunk_mb: 16,
    throttle_ms: 250,
    settings_json: { throttle_ms: 250, cooldown_sec: 5, max_retries: 4, timeout_sec: 120, max_chunk_mb: 16, role: 'warm', read_priority: 30 },
    fields_json: [
      { key: 'homeserver', label: 'Homeserver', type: 'text', default: 'https://mozilla.modular.im', placeholder: 'https://mozilla.modular.im', required: true },
      { key: 'roomId', label: 'Room ID (!abc:server)', type: 'text', placeholder: '!abc123:mozilla.org', required: true },
      { key: 'token', label: 'Access Token (mat_... / syt_...)', type: 'password', placeholder: 'mat_... (необяз., если есть refresh_token)' },
      { key: 'refreshToken', label: 'OAuth Refresh Token (mar_..., необяз.)', type: 'password', placeholder: 'mar_...' },
      { key: 'clientId', label: 'OAuth Client ID (для refresh_token, необяз.)', type: 'text', placeholder: 'client_id из DevTools / OAuth' },
      { key: 'tokenEndpoint', label: 'OAuth Token Endpoint (необяз., авто)', type: 'text', placeholder: 'https://chat.mozilla.org/account/oauth2/token' },
    ],
    code: `const base = (n) => { let s = String(n.homeserver || 'https://matrix.org').trim().replace(/\\/+$/, ''); return /^https?:\\/\\//i.test(s) ? s : 'https://' + s; };
const refreshLocks = new Map();

function nodeCacheKey(node, ctx) {
  if (ctx.nodeId && ctx.nodeId !== 'test') return 'mxoauth:' + ctx.nodeId;
  return 'mxoauth:h:' + ctx.crypto.createHash('sha1').update(base(node) + '|' + String(node.roomId || '') + '|' + String(node.clientId || '')).digest('hex').slice(0, 12);
}

async function resolveTokenEndpoint(node, ctx) {
  if (node.tokenEndpoint && String(node.tokenEndpoint).trim()) return String(node.tokenEndpoint).trim();
  const hs = base(node);
  const ck = 'mxmeta:' + hs;
  const cached = await ctx.redis.get(ck);
  if (cached) return cached;
  const r = await ctx.fetch(hs + '/_matrix/client/v1/auth_metadata');
  if (!r.ok) throw new Error('Не удалось получить auth_metadata от ' + hs + ' (HTTP ' + r.status + ') — укажите Token Endpoint вручную');
  const j = await r.json();
  if (!j.token_endpoint) throw new Error('В auth_metadata отсутствует token_endpoint');
  await ctx.redis.set(ck, String(j.token_endpoint), 86400);
  return String(j.token_endpoint);
}

async function getStoredOAuth(node, ctx) {
  const key = nodeCacheKey(node, ctx);
  const raw = await ctx.redis.get(key);
  if (raw) {
    try { return JSON.parse(raw); } catch {}
  }
  return {
    accessToken: String(node.token || '').trim(),
    refreshToken: String(node.refreshToken || '').trim(),
    expiresAt: 0,
  };
}

async function refreshAccessToken(node, ctx, failedAccessToken = '') {
  const key = nodeCacheKey(node, ctx);
  if (refreshLocks.has(key)) return refreshLocks.get(key);

  const task = (async () => {
    const stored = await getStoredOAuth(node, ctx);
    if (
      stored.accessToken &&
      stored.accessToken !== failedAccessToken &&
      (!stored.expiresAt || Date.now() < stored.expiresAt - 15000)
    ) {
      node.token = stored.accessToken;
      if (stored.refreshToken) node.refreshToken = stored.refreshToken;
      return stored.accessToken;
    }

    const curRefresh = stored.refreshToken || String(node.refreshToken || '').trim();
    if (!curRefresh) {
      throw new Error('Токен Matrix протух (401 M_UNKNOWN_TOKEN), а refresh_token не задан — обновите токен в ноде');
    }

    const tokenUrl = await resolveTokenEndpoint(node, ctx);
    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: curRefresh,
    });
    if (node.clientId && String(node.clientId).trim()) {
      params.set('client_id', String(node.clientId).trim());
    }

    const res = await ctx.fetch(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
    const txt = await res.text();
    if (!res.ok) {
      const err = new Error('Matrix OAuth refresh HTTP ' + res.status + ': ' + txt.slice(0, 180));
      err.noRetry = true;
      throw err;
    }

    const data = JSON.parse(txt);
    if (!data.access_token) throw new Error('OAuth refresh не вернул access_token');

    const nextAccess = String(data.access_token);
    const nextRefresh = String(data.refresh_token || curRefresh);
    const expiresIn = Number(data.expires_in || 0);
    const expiresAt = expiresIn > 30 ? Date.now() + (expiresIn - 45) * 1000 : 0;

    await ctx.redis.set(key, JSON.stringify({ accessToken: nextAccess, refreshToken: nextRefresh, expiresAt }), 90 * 86400);
    node.token = nextAccess;
    node.refreshToken = nextRefresh;

    await ctx.updateNodeConfig({ token: nextAccess, refreshToken: nextRefresh });
    ctx.log('INFO', 'OAuth токен Matrix автоматически обновлён' + (expiresIn ? ' (TTL ' + expiresIn + 'с)' : ''));
    return nextAccess;
  })().finally(() => {
    refreshLocks.delete(key);
  });

  refreshLocks.set(key, task);
  return task;
}

async function getValidAccessToken(node, ctx) {
  const stored = await getStoredOAuth(node, ctx);
  const tok = stored.accessToken || String(node.token || '').trim();
  const hasRefresh = Boolean(stored.refreshToken || String(node.refreshToken || '').trim());
  if (!tok && hasRefresh) return refreshAccessToken(node, ctx, '');
  if (hasRefresh && stored.expiresAt && Date.now() >= stored.expiresAt) {
    return refreshAccessToken(node, ctx, tok);
  }
  return tok;
}

async function mxFetch(node, ctx, url, makeInit) {
  let tok = await getValidAccessToken(node, ctx);
  if (!tok) throw new Error('Укажите Access Token или Refresh Token для Matrix');
  let res = await ctx.fetch(url, makeInit(tok));
  if (res.status === 401) {
    const hasRefresh = Boolean((await getStoredOAuth(node, ctx)).refreshToken || String(node.refreshToken || '').trim());
    if (hasRefresh) {
      tok = await refreshAccessToken(node, ctx, tok);
      res = await ctx.fetch(url, makeInit(tok));
    }
  }
  return res;
}

return {
  async test(node, ctx) {
    const hs = base(node);
    const w = await mxFetch(node, ctx, hs + '/_matrix/client/v3/account/whoami', (tok) => ({
      headers: { Authorization: 'Bearer ' + tok },
    }));
    const wt = await w.text();
    if (w.status === 401) throw new Error('Токен Matrix протух или отозван (401 M_UNKNOWN_TOKEN)');
    if (!w.ok) throw new Error('Matrix whoami HTTP ' + w.status + ': ' + wt.slice(0, 120));
    const who = JSON.parse(wt);

    const jr = await mxFetch(node, ctx, hs + '/_matrix/client/v3/joined_rooms', (tok) => ({
      headers: { Authorization: 'Bearer ' + tok },
    }));
    const rooms = (JSON.parse(await ctx.assertOk(jr, 'Matrix rooms')).joined_rooms) || [];
    if (!rooms.includes(String(node.roomId).trim())) throw new Error('Аккаунт ' + who.user_id + ' не состоит в комнате ' + node.roomId);

    let maxUploadMb = 16;
    try {
      const cfg = await mxFetch(node, ctx, hs + '/_matrix/media/v3/config', (tok) => ({
        headers: { Authorization: 'Bearer ' + tok },
      }));
      if (cfg.ok) { const j = await cfg.json(); if (j['m.upload.size']) maxUploadMb = Math.floor(j['m.upload.size'] / 1048576); }
    } catch {}
    return { ok: true, userId: who.user_id, maxUploadMb, oauthRefresh: Boolean(node.refreshToken) };
  },

  async upload(buf, chunkIndex, node, ctx) {
    const hs = base(node);
    const fname = ctx.uuid() + '.dat';
    const up = await mxFetch(
      node,
      ctx,
      hs + '/_matrix/media/v3/upload?filename=' + encodeURIComponent(fname),
      (tok) => ({
        method: 'POST',
        headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(buf),
      })
    );
    const uj = JSON.parse(await ctx.assertOk(up, 'Matrix upload'));
    if (!uj.content_uri) throw new Error('Matrix не вернул content_uri');

    const txn = ctx.uuid();
    const ev = await mxFetch(
      node,
      ctx,
      hs + '/_matrix/client/v3/rooms/' + encodeURIComponent(node.roomId) + '/send/m.room.message/' + txn,
      (tok) => ({
        method: 'PUT',
        headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
        body: JSON.stringify({ msgtype: 'm.file', body: fname, url: uj.content_uri, info: { size: buf.length, mimetype: 'application/octet-stream' } }),
      })
    );
    const ej = JSON.parse(await ctx.assertOk(ev, 'Matrix send'));
    return { mxcUri: uj.content_uri, eventId: ej.event_id || '' };
  },

  async download(meta, node, ctx) {
    const m = String(meta.mxcUri || '').match(/^mxc:\\/\\/([^/]+)\\/(.+)$/);
    if (!m) throw new Error('Некорректный mxcUri: ' + meta.mxcUri);
    const hs = base(node);
    let res = await mxFetch(
      node,
      ctx,
      hs + '/_matrix/client/v1/media/download/' + encodeURIComponent(m[1]) + '/' + encodeURIComponent(m[2]),
      (tok) => ({ headers: { Authorization: 'Bearer ' + tok } })
    );
    if (res.status === 404) {
      res = await ctx.fetch(hs + '/_matrix/media/v3/download/' + encodeURIComponent(m[1]) + '/' + encodeURIComponent(m[2]));
    }
    if (!res.ok) throw new Error('Matrix download HTTP ' + res.status);
    return Buffer.from(await res.arrayBuffer());
  },

  async remove(meta, node, ctx) {
    if (!meta.eventId) return;
    await mxFetch(
      node,
      ctx,
      base(node) + '/_matrix/client/v3/rooms/' + encodeURIComponent(node.roomId) + '/redact/' + encodeURIComponent(meta.eventId) + '/' + ctx.uuid(),
      (tok) => ({
        method: 'PUT',
        headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
        body: '{}',
      })
    );
  },
};`,
  },
  {
    slug: 'taverns',
    name: 'Taverns',
    badge: 'TV',
    color: '#f59e0b',
    max_chunk_mb: 100,
    throttle_ms: 500,
    settings_json: { throttle_ms: 500, cooldown_sec: 5, max_retries: 4, timeout_sec: 120, max_chunk_mb: 100 },
    fields_json: [
      { key: 'apiUrl', label: 'API URL', type: 'text', default: 'https://api.tav.gg', required: true },
      { key: 'authPrefix', label: 'Префикс Authorization', type: 'select', default: 'Bot ', options: [{ label: 'Bot <token>', value: 'Bot ' }, { label: 'Bearer <token>', value: 'Bearer ' }, { label: 'Без префикса', value: '' }] },
      { key: 'token', label: 'Bot Token', type: 'password', required: true },
      { key: 'channelId', label: 'Channel ID', type: 'text', required: true },
      { key: 'uploadPath', label: 'Путь загрузки', type: 'text', default: '/v1/channels/{channelId}/messages', required: true },
      { key: 'fileField', label: 'Имя multipart-поля', type: 'text', default: 'file', required: true },
    ],
    code: `const base = (n) => String(n.apiUrl || 'https://api.tav.gg').replace(/\\/+$/, '');
const headers = (n) => ({ Authorization: String(n.authPrefix || '') + String(n.token || '').trim() });
const resolvePath = (tpl, n, msgId = '') => String(tpl).replace('{channelId}', encodeURIComponent(n.channelId)).replace('{messageId}', encodeURIComponent(msgId));

return {
  async test(node, ctx) {
    const res = await ctx.fetch(base(node) + '/v1/users/@me', { headers: headers(node) });
    const me = JSON.parse(await ctx.assertOk(res, 'Taverns users/@me'));
    return { ok: true, user: me.username || me.id || 'ok' };
  },
  async upload(buf, chunkIndex, node, ctx) {
    const mp = ctx.multipart(node.fileField || 'file', ctx.uuid() + '.dat', buf, 'application/octet-stream');
    const url = base(node) + resolvePath(node.uploadPath || '/v1/channels/{channelId}/messages', node);
    const res = await ctx.fetch(url, { method: 'POST', headers: { ...headers(node), ...mp.headers }, body: mp.body });
    const txt = await ctx.assertOk(res, 'Taverns upload');
    const msg = JSON.parse(txt);
    const att = (msg.attachments && msg.attachments[0]) || msg.attachment || msg;
    const fileUrl = att.url || att.cdn_url || msg.url;
    if (!fileUrl) throw new Error('Не найден url вложения: ' + txt.slice(0, 200));
    return { messageId: String(msg.id || msg.message_id || ''), attachmentId: String(att.id || ''), url: fileUrl };
  },
  async download(meta, node, ctx) {
    let res = await ctx.fetch(meta.url);
    if (!res.ok && meta.messageId) {
      const mRes = await ctx.fetch(base(node) + '/v1/channels/' + encodeURIComponent(node.channelId) + '/messages/' + encodeURIComponent(meta.messageId), { headers: headers(node) });
      if (mRes.ok) { const msg = await mRes.json(); const fresh = msg.attachments && msg.attachments[0] && msg.attachments[0].url; if (fresh) res = await ctx.fetch(fresh); }
    }
    if (!res.ok) throw new Error('Taverns download HTTP ' + res.status);
    return Buffer.from(await res.arrayBuffer());
  },
  async remove(meta, node, ctx) {
    if (!meta.messageId) return;
    await ctx.fetch(base(node) + '/v1/channels/' + encodeURIComponent(node.channelId) + '/messages/' + encodeURIComponent(meta.messageId), { method: 'DELETE', headers: headers(node) });
  },
};`,
  },
  {
    slug: 'discord',
    name: 'Discord',
    badge: 'DC',
    color: '#5865F2',
    max_chunk_mb: 19,
    throttle_ms: 400,
    settings_json: { throttle_ms: 400, cooldown_sec: 5, max_retries: 4, timeout_sec: 120, max_chunk_mb: 19 },
    fields_json: [
      { key: 'token', label: 'Bot Token', type: 'password', required: true },
      { key: 'channelId', label: 'Channel ID', type: 'text', required: true },
    ],
    code: `const API = 'https://discord.com/api/v10';
const auth = (n) => ({ Authorization: 'Bot ' + String(n.token || '').trim() });

return {
  async test(node, ctx) {
    const ch = JSON.parse(await ctx.assertOk(await ctx.fetch(API + '/channels/' + encodeURIComponent(node.channelId), { headers: auth(node) }), 'Discord channel'));
    return { ok: true, channel: ch.name || node.channelId };
  },
  async upload(buf, chunkIndex, node, ctx) {
    const mp = ctx.multipart('files[0]', ctx.uuid() + '.dat', buf, 'application/octet-stream');
    const msg = JSON.parse(await ctx.assertOk(await ctx.fetch(API + '/channels/' + encodeURIComponent(node.channelId) + '/messages', { method: 'POST', headers: { ...auth(node), ...mp.headers }, body: mp.body }), 'Discord upload'));
    const att = msg.attachments && msg.attachments[0];
    if (!att || !att.url) throw new Error('Discord не вернул attachment url');
    await ctx.redis.set('dcurl:' + msg.id, att.url, 3600);
    return { messageId: msg.id, attachmentId: att.id };
  },
  async download(meta, node, ctx) {
    const key = 'dcurl:' + meta.messageId;
    let url = await ctx.redis.get(key);
    let res = url ? await ctx.fetch(url) : null;
    if (!res || !res.ok) {
      const msg = JSON.parse(await ctx.assertOk(await ctx.fetch(API + '/channels/' + encodeURIComponent(node.channelId) + '/messages/' + encodeURIComponent(meta.messageId), { headers: auth(node) }), 'Discord refresh URL'));
      url = msg.attachments && msg.attachments[0] && msg.attachments[0].url;
      if (!url) throw new Error('URL не найден: ' + meta.messageId);
      await ctx.redis.set(key, url, 3600);
      res = await ctx.fetch(url);
    }
    if (!res.ok) throw new Error('Discord CDN HTTP ' + res.status);
    return Buffer.from(await res.arrayBuffer());
  },
  async remove(meta, node, ctx) {
    await ctx.redis.del('dcurl:' + meta.messageId);
    await ctx.fetch(API + '/channels/' + encodeURIComponent(node.channelId) + '/messages/' + encodeURIComponent(meta.messageId), { method: 'DELETE', headers: auth(node) });
  },
};`,
  },
  {
    slug: 'gitlab',
    name: 'GitLab Pkg',
    badge: 'GL',
    color: '#fc6d26',
    max_chunk_mb: 190,
    throttle_ms: 200,
    settings_json: { throttle_ms: 200, cooldown_sec: 5, max_retries: 4, timeout_sec: 180, max_chunk_mb: 190 },
    fields_json: [
      { key: 'baseUrl', label: 'GitLab URL', type: 'text', default: 'https://gitlab.com', required: true },
      { key: 'projectId', label: 'Project ID (число)', type: 'text', required: true },
      { key: 'token', label: 'Personal/Deploy Token (api)', type: 'password', required: true },
    ],
    code: `const base = (n) => String(n.baseUrl || 'https://gitlab.com').replace(/\\/+$/, '');
const hdr = (n) => ({ 'PRIVATE-TOKEN': String(n.token || '').trim() });

return {
  async test(node, ctx) {
    const p = JSON.parse(await ctx.assertOk(await ctx.fetch(base(node) + '/api/v4/projects/' + encodeURIComponent(node.projectId), { headers: hdr(node) }), 'GitLab project'));
    return { ok: true, project: p.path_with_namespace };
  },
  async upload(buf, chunkIndex, node, ctx) {
    const pkgName = 'vc_' + ctx.uuid().replace(/-/g, ''), pkgVer = '1.0.0', fileName = 'c_' + chunkIndex + '.dat';
    const url = base(node) + '/api/v4/projects/' + encodeURIComponent(node.projectId) + '/packages/generic/' + pkgName + '/' + pkgVer + '/' + fileName;
    await ctx.assertOk(await ctx.fetch(url, { method: 'PUT', headers: { ...hdr(node), 'Content-Type': 'application/octet-stream' }, body: new Uint8Array(buf) }), 'GitLab upload');
    return { pkgName, pkgVer, fileName };
  },
  async download(meta, node, ctx) {
    const url = base(node) + '/api/v4/projects/' + encodeURIComponent(node.projectId) + '/packages/generic/' + meta.pkgName + '/' + meta.pkgVer + '/' + meta.fileName;
    const res = await ctx.fetch(url, { headers: hdr(node) });
    if (!res.ok) throw new Error('GitLab download HTTP ' + res.status);
    return Buffer.from(await res.arrayBuffer());
  },
  async remove(meta, node, ctx) {
    const listRes = await ctx.fetch(base(node) + '/api/v4/projects/' + encodeURIComponent(node.projectId) + '/packages?package_name=' + encodeURIComponent(meta.pkgName), { headers: hdr(node) });
    if (!listRes.ok) return;
    for (const p of await listRes.json()) {
      await ctx.fetch(base(node) + '/api/v4/projects/' + encodeURIComponent(node.projectId) + '/packages/' + p.id, { method: 'DELETE', headers: hdr(node) });
    }
  },
};`,
  },
];

export class PluginClusterEngine {
  private plugins = new Map<string, StoragePluginRecord>();
  private adapters = new Map<string, PluginAdapter>();
  private nodes = new Map<string, PluginNodeRecord>();
    private rrByPlugin = new Map<string, string[]>();
  private rrIndex = new Map<string, number>();
  private lastCall = new Map<string, number>();
  // Очередь промисов для сериализации параллельных throttle-вызовов на одну ноду:
  // без этого N параллельных worker'ов проходят throttle одновременно и флудят API.
  private throttleQueue = new Map<string, Promise<void>>();
  private onNodeConfigSave?: (nodeId: string, nextConfig: Record<string, any>) => Promise<void>;
  // Защита от наложения фоновых reconcile-проходов (setInterval в вызывающем коде):
  // пока один reconcile не завершился, следующий тик интервала его пропускает.
  private reconcileRunning = false;

  constructor(
    private redis: Redis,
    private cryptoHelper: CryptoHelper,
    private getConfig: () => RuntimeConfig,
    private log: LogFn
  ) {}

  public setOnNodeConfigSave(cb: (nodeId: string, nextConfig: Record<string, any>) => Promise<void>) {
    this.onNodeConfigSave = cb;
  }

  public setState(pluginList: StoragePluginRecord[], nodeList: PluginNodeRecord[]) {
    this.plugins.clear(); this.adapters.clear(); this.nodes.clear(); this.rrByPlugin.clear();
    for (const p of pluginList) {
      this.plugins.set(p.id, p);
      if (p.is_enabled) {
        try { this.adapters.set(p.id, compilePluginCode(p.code, p.slug)); }
        catch (err: any) { this.log('ERROR', 'PLUGIN', `Ошибка компиляции "${p.name}" (${p.slug}): ${err.message}`); }
      }
    }
    for (const n of nodeList) {
      this.nodes.set(n.id, n);
      if (n.isActive && this.adapters.has(n.pluginId)) {
        const arr = this.rrByPlugin.get(n.pluginId) || [];
        arr.push(n.id);
        this.rrByPlugin.set(n.pluginId, arr);
      }
    }
  }

    public clearCooldown(nodeId: string) {
    const n = this.nodes.get(nodeId);
    if (n) n.cooldownUntil = 0;
  }

  /**
   * Запуск фоновой reconcile-операции под мьютексом isRunning:
   * если предыдущий проход ещё идёт — сразу возвращаем null, не накладываясь.
   */
  public async runReconcile<T>(fn: () => Promise<T>): Promise<T | null> {
    if (this.reconcileRunning) return null;
    this.reconcileRunning = true;
    try {
      return await fn();
    } finally {
      this.reconcileRunning = false;
    }
  }

  public isReconcileRunning() {
    return this.reconcileRunning;
  }

  public isNodeReady(pluginId: string, nodeId: string): boolean {
    const p = this.plugins.get(pluginId);
    const n = this.nodes.get(nodeId);
    if (!p || !p.is_enabled || !this.adapters.has(pluginId) || !n || !n.isActive) return false;
    return !n.cooldownUntil || n.cooldownUntil <= Date.now();
  }

  public isNodeEnabled(pluginId: string, nodeId: string): boolean {
    const p = this.plugins.get(pluginId);
    const n = this.nodes.get(nodeId);
    return Boolean(p && p.is_enabled && this.adapters.has(pluginId) && n && n.isActive);
  }

  public getEffectiveProfile(plugin: StoragePluginRecord, nodeOverrides?: NodeOverrides): ServiceProfile {
    const cfg = this.getConfig();
    const base: ServiceProfile = {
      throttle_ms: plugin.settings_json?.throttle_ms ?? plugin.throttle_ms ?? 400,
      cooldown_sec: plugin.settings_json?.cooldown_sec ?? 5,
      max_retries: plugin.settings_json?.max_retries ?? cfg.max_retries ?? 4,
      timeout_sec: plugin.settings_json?.timeout_sec ?? cfg.request_timeout_sec ?? 120,
      max_chunk_mb: plugin.settings_json?.max_chunk_mb ?? plugin.max_chunk_mb ?? 16,
    };
    return resolveEffectiveProfile(base, cleanOverrides(nodeOverrides));
  }

  public getActivePluginSlugs(): string[] {
    const out: string[] = [];
    for (const [pluginId, keys] of this.rrByPlugin.entries()) {
      if (!keys.length) continue;
      const p = this.plugins.get(pluginId);
      if (p?.is_enabled && this.adapters.has(pluginId)) out.push(p.slug);
    }
    return out;
  }

  public getPluginBySlug(slug: string): StoragePluginRecord | undefined {
    for (const p of this.plugins.values()) if (p.slug === slug) return p;
    return undefined;
  }

  public hasActiveNodesForSlug(slug: string): boolean {
    const p = this.getPluginBySlug(slug);
    return Boolean(p && p.is_enabled && this.adapters.has(p.id) && (this.rrByPlugin.get(p.id)?.length || 0) > 0);
  }

  public getNodesStatus() {
    const now = Date.now();
    return Array.from(this.nodes.values()).map((n) => ({
      id: n.id, pluginId: n.pluginId, name: n.name, isActive: n.isActive,
      status: !n.isActive || !this.adapters.has(n.pluginId) ? 'disabled' : n.cooldownUntil && n.cooldownUntil > now ? 'cooldown' : 'online',
      cooldownSec: n.cooldownUntil && n.cooldownUntil > now ? Math.ceil((n.cooldownUntil - now) / 1000) : 0,
    }));
  }

  private buildCtx(
    label: string,
    nodeId: string,
    timeoutSec?: number,
    saveMetaCb?: (refId: string, meta: Record<string, any>) => Promise<void>,
    updateNodeConfigCb?: (patch: Record<string, any>) => Promise<void>
  ): PluginContext {
    const cfg = this.getConfig();
    const timeoutMs = Math.max(10, timeoutSec || cfg.request_timeout_sec || 120) * 1000;
    return {
      nodeId,
      fetch: (url, init = {}) => fetch(url, { ...init, signal: init.signal || AbortSignal.timeout(timeoutMs) }),
      assertOk: async (res, lbl = label) => {
        const txt = await res.text();
        if (!res.ok) throw new Error(`${lbl} HTTP ${res.status}: ${txt.slice(0, 220)}`);
        return txt;
      },
      multipart: (fieldName, filename, buf, contentType = 'application/octet-stream') => {
        const boundary = `----VaultCloud${crypto.randomBytes(12).toString('hex')}`;
        const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`, 'utf8');
        const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
        const body = Buffer.concat([head, buf, tail]);
        return {
          body: body as unknown as BodyInit,
          headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': String(body.length) },
        };
      },
      saveMeta: saveMetaCb || (async () => {}),
      updateNodeConfig: updateNodeConfigCb || (async () => {}),
      uuid: () => crypto.randomUUID(),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      log: (level, msg, meta) => this.log(level, label, msg, meta),
      redis: {
        get: (key) => this.redis.get(key),
        set: async (key, val, ttlSec) => { if (ttlSec && ttlSec > 0) await this.redis.set(key, val, 'EX', ttlSec); else await this.redis.set(key, val); },
        del: async (key) => { await this.redis.del(key); },
      },
      config: cfg,
      crypto,
    };
  }

  private makeConfigUpdater(node: PluginNodeRecord) {
    return async (patch: Record<string, any>) => {
      if (!patch || typeof patch !== 'object') return;
      Object.assign(node.config, patch);
      if (this.onNodeConfigSave) {
        await this.onNodeConfigSave(node.id, { ...node.config }).catch(() => {});
      }
    };
  }

  private async throttle(node: PluginNodeRecord, ms: number) {
    if (ms <= 0) return;
    // Сериализуем параллельные вызовы на одну ноду через очередь промисов:
    // каждый следующий ждёт завершения предыдущего, иначе N worker'ов
    // проходят throttle одновременно и флудят API (VK [9] Flood control).
    const prev = this.throttleQueue.get(node.id) || Promise.resolve();
    let release: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    this.throttleQueue.set(node.id, gate);
    try {
      await prev;
      const now = Date.now();
      const wait = ms - (now - (this.lastCall.get(node.id) || 0));
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      this.lastCall.set(node.id, Date.now());
    } finally {
      release!();
      // Чистим очередь когда она пуста (последний в очереди)
      if (this.throttleQueue.get(node.id) === gate) {
        this.throttleQueue.delete(node.id);
      }
    }
  }

  private async acquireNodeForPlugin(pluginId: string, specificNodeId?: string) {
    const plugin = this.plugins.get(pluginId);
    const adapter = this.adapters.get(pluginId);
    if (!plugin || !adapter) {
      const err: any = new Error(`Сервис ${pluginId} выключен или содержит ошибку компиляции`);
      err.noRetry = true; throw err;
    }
    if (specificNodeId) {
      const n = this.nodes.get(specificNodeId);
      if (!n) { const err: any = new Error(`Нода ${specificNodeId} удалена`); err.noRetry = true; throw err; }
      const eff = this.getEffectiveProfile(plugin, n.settings);
      await this.throttle(n, eff.throttle_ms);
      return { node: n, plugin, adapter, eff };
    }
    const keys = this.rrByPlugin.get(pluginId) || [];
    if (!keys.length) { const err: any = new Error(`Нет активных нод для "${plugin.name}"`); err.noRetry = true; throw err; }
    const now = Date.now();
    const startIdx = this.rrIndex.get(pluginId) || 0;
    let minWait = Infinity, earliest = this.nodes.get(keys[0])!;
    for (let i = 0; i < keys.length; i++) {
      const n = this.nodes.get(keys[(startIdx + i) % keys.length])!;
      const left = (n.cooldownUntil || 0) - now;
      if (left <= 0) {
        this.rrIndex.set(pluginId, (startIdx + i + 1) % keys.length);
        const eff = this.getEffectiveProfile(plugin, n.settings);
        await this.throttle(n, eff.throttle_ms);
        return { node: n, plugin, adapter, eff };
      }
      if (left < minWait) { minWait = left; earliest = n; }
    }
    if (minWait > 15_000) {
      const err: any = new Error(`Все ноды "${plugin.name}" на паузе (${Math.ceil(minWait / 1000)}с)`);
      err.noRetry = true; throw err;
    }
    await new Promise((r) => setTimeout(r, Math.min(10_000, Math.max(400, minWait))));
    const eff = this.getEffectiveProfile(plugin, earliest.settings);
    await this.throttle(earliest, eff.throttle_ms);
    return { node: earliest, plugin, adapter, eff };
  }

  public async testPluginNode(
    plugin: StoragePluginRecord,
    config: Record<string, any>,
    overrides?: NodeOverrides,
    nodeId = 'test'
  ) {
    const adapter = compilePluginCode(plugin.code, plugin.slug);
    if (typeof adapter.test !== 'function') return { ok: true, skipped: true };
    const eff = this.getEffectiveProfile(plugin, overrides);
    const realNode = nodeId !== 'test' ? this.nodes.get(nodeId) : undefined;
    const updater = nodeId !== 'test'
      ? async (patch: Record<string, any>) => {
          if (!patch || typeof patch !== 'object') return;
          Object.assign(config, patch);
          if (realNode) Object.assign(realNode.config, patch);
          if (this.onNodeConfigSave) await this.onNodeConfigSave(nodeId, { ...config }).catch(() => {});
        }
      : undefined;
    return await adapter.test(
      config,
      this.buildCtx(plugin.badge || plugin.slug.toUpperCase(), nodeId, Math.min(30, eff.timeout_sec), undefined, updater)
    );
  }

  public async uploadEncryptedChunk(slug: string, encrypted: Buffer, chunkIndex: number): Promise<PluginChunkMeta> {
    const plugin = this.getPluginBySlug(slug);
    if (!plugin) { const err: any = new Error(`Сервис "${slug}" не найден`); err.noRetry = true; throw err; }
    const cfg = this.getConfig();
    const baseEff = this.getEffectiveProfile(plugin);
    const cat = plugin.badge || plugin.slug.toUpperCase();
    return withRetry(
      async () => {
        const t0 = Date.now();
        const { node, adapter, eff } = await this.acquireNodeForPlugin(plugin.id);
        try {
          const meta = await adapter.upload(
            encrypted,
            chunkIndex,
            node.config,
            this.buildCtx(cat, node.id, eff.timeout_sec, undefined, this.makeConfigUpdater(node))
          );
          if (!meta || typeof meta !== 'object') throw new Error(`upload() должен вернуть JSON-объект`);
          const ms = Date.now() - t0;
          if (cfg.log_chunk_details) {
            const mbps = (encrypted.length / 1024 / 1024 / Math.max(0.001, ms / 1000)).toFixed(1);
            this.log('INFO', cat, `Чанк #${chunkIndex} загружен в ${node.name} за ${ms} мс (${mbps} МБ/с)`);
          }
          return { pluginId: plugin.id, nodeId: node.id, meta };
        } catch (err: any) {
          const msg = String(err?.message || '');
          if (/HTTP\s*(401|403|404)\b/i.test(msg)) err.noRetry = true;
          const isFlake = Boolean(err?.isFlake) || msg.includes('no_file') || msg.includes('not saved') || msg.includes('multipart failed');
          if (!err?.noRetry && !isFlake) node.cooldownUntil = Date.now() + eff.cooldown_sec * 1000;
          throw err;
        }
      },
      baseEff.max_retries,
      (attempt, err, delayMs) => this.log('WARN', cat, `Сбой чанка #${chunkIndex} (${err.message}). Повтор ${attempt}/${baseEff.max_retries} через ${delayMs} мс`)
    );
  }

  public async finalizeRefs(
    refs: Array<{ refId: string; chunkIndex: number; pluginId: string; nodeId: string; meta: Record<string, any> }>,
    saveMetaCb: (refId: string, meta: Record<string, any>) => Promise<void>
  ): Promise<void> {
    const byNode = new Map<string, typeof refs>();
    for (const r of refs) {
      const arr = byNode.get(r.nodeId) || [];
      arr.push(r);
      byNode.set(r.nodeId, arr);
    }

    for (const [nodeId, list] of byNode.entries()) {
      const { node, plugin, adapter, eff } = await this.acquireNodeForPlugin(list[0].pluginId, nodeId);
      if (typeof adapter.finalize !== 'function') continue;
      const cat = plugin.badge || plugin.slug.toUpperCase();
      const ctx = this.buildCtx(cat, node.id, eff.timeout_sec, saveMetaCb, this.makeConfigUpdater(node));
      const items: FinalizeItem[] = list.map((r) => ({ refId: r.refId, chunkIndex: r.chunkIndex, meta: { ...r.meta } }));
      await adapter.finalize(items, node.config, ctx);
    }
  }

  /** Возвращает зашифрованный буфер (кэш централизован в server.ts по chunk_id) */
  public async downloadRawChunk(
    pluginId: string,
    nodeId: string,
    meta: Record<string, any>,
    chunkIndex: number,
    retriesOverride?: number
  ): Promise<{ encrypted: Buffer; ms: number; nodeName: string; badge: string }> {
    const cfg = this.getConfig();
    const pluginRef = this.plugins.get(pluginId);
    const nodeRef = this.nodes.get(nodeId);
    const defaultRetries = pluginRef ? this.getEffectiveProfile(pluginRef, nodeRef?.settings).max_retries : cfg.max_retries;
    const retries = retriesOverride !== undefined ? Math.max(1, retriesOverride) : defaultRetries;
    const cat = pluginRef?.badge || 'PLUGIN';

    return withRetry(
      async () => {
        const t0 = Date.now();
        const { node, adapter, eff } = await this.acquireNodeForPlugin(pluginId, nodeId);
        try {
                    const encrypted = toBufferSafe(await adapter.download(
            meta,
            node.config,
            this.buildCtx(cat, node.id, eff.timeout_sec, undefined, this.makeConfigUpdater(node))
          ));
          // Sanity-проверка длины ДО дешифровки: обрезанный/частичный ответ CDN
          // иначе упал бы на AES-GCM с невнятной ошибкой auth tag.
          if (encrypted.length === 0 || encrypted.length > 2 * 1024 * 1024 * 1024) {
            throw new Error(`[${cat}] Нода ${node.name} вернула некорректную длину чанка #${chunkIndex}: ${encrypted.length} Б`);
          }
          const ms = Date.now() - t0;
          if (cfg.log_chunk_details) {
            const mbps = (encrypted.length / 1024 / 1024 / Math.max(0.001, ms / 1000)).toFixed(1);
            this.log('INFO', 'STREAM', `[${cat}] Чанк #${chunkIndex} скачан из ${node.name} за ${ms} мс (${mbps} МБ/с)`);
          }
          return { encrypted, ms, nodeName: node.name, badge: cat };
        } catch (err: any) {
          const msg = String(err?.message || '');
          if (/HTTP\s*(401|403|404|410)\b/i.test(msg)) {
            err.noRetry = true;
          } else {
            node.cooldownUntil = Date.now() + eff.cooldown_sec * 1000;
          }
          throw err;
        }
      },
      retries,
      (attempt, err, delayMs) => this.log('WARN', 'STREAM', `Повтор [${cat}] чанка #${chunkIndex} (${attempt}): ${err.message} (через ${delayMs} мс)`)
    );
  }

  public async downloadAndDecryptChunk(
    pluginId: string, nodeId: string, meta: Record<string, any>,
    dek: Buffer, ivHex: string, authTagHex: string, chunkIndex: number, refId: string
  ): Promise<Buffer> {
    const cfg = this.getConfig();
    const cacheKey = `chunk:pl:${refId}`;
    if (cfg.cache_chunk_ttl_sec > 0) {
      const cached = await this.redis.getBuffer(cacheKey);
      if (cached) return this.cryptoHelper.decryptBuffer(cached, dek, ivHex, authTagHex);
    }
    const { encrypted } = await this.downloadRawChunk(pluginId, nodeId, meta, chunkIndex);
    if (cfg.cache_chunk_ttl_sec > 0) await this.redis.set(cacheKey, encrypted, 'EX', cfg.cache_chunk_ttl_sec).catch(() => {});
    return this.cryptoHelper.decryptBuffer(encrypted, dek, ivHex, authTagHex);
  }

  public async deleteRefs(refs: Array<{ id: string; pluginId: string; nodeId: string; meta: Record<string, any> }>) {
    const byNode = new Map<string, typeof refs>();
    for (const r of refs) {
      await this.redis.del(`chunk:pl:${r.id}`).catch(() => {});
      const arr = byNode.get(r.nodeId) || [];
      arr.push(r);
      byNode.set(r.nodeId, arr);
    }

    for (const [nodeId, list] of byNode.entries()) {
      let pair;
      try { pair = await this.acquireNodeForPlugin(list[0].pluginId, nodeId); } catch { continue; }
      const cat = pair.plugin.badge || 'PLUGIN';
      const ctx = this.buildCtx(cat, pair.node.id, pair.eff.timeout_sec, undefined, this.makeConfigUpdater(pair.node));

      if (typeof pair.adapter.removeBatch === 'function') {
        try {
          await pair.adapter.removeBatch(
            list.map((r) => ({ refId: r.id, meta: r.meta })),
            pair.node.config,
            ctx
          );
        } catch (err: any) {
          this.log('WARN', cat, `removeBatch() пропущен на ${pair.node.name}: ${err.message}`);
        }
        continue;
      }

      if (typeof pair.adapter.remove !== 'function') continue;
      for (const r of list) {
        try { await pair.adapter.remove(r.meta, pair.node.config, ctx); }
        catch (err: any) { this.log('WARN', cat, `remove() пропущен на ${pair.node.name}: ${err.message}`); }
      }
    }
  }
}
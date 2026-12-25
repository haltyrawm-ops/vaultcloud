// --- server_part2: продолжение server.ts (DELETE thumbnail, UPLOAD, REPLICATION, AUTO-REBALANCER) ---
import type { FastifyInstance } from 'fastify';
import crypto from 'crypto';
import { decryptString, encryptBuffer, encryptString } from './core';
import type { ReplicationJob } from './server';
import {
MASTER_KEY, pool, redis,
tgEngine, pluginEngine,
writeLog,
inFlightChunkUploads,
invalidateFileMeta,
weightedWriteCursor,
isQuotaError, isServiceQuotaBlocked, markServiceQuotaBlocked,
isFloodControlError, isServiceFloodBlocked, markServiceFloodBlocked,
addDailyUploadBytes,
getServiceBalancerPolicy, roleScoreBonus,
replicationJobs,
applyTgThrottle, deleteVfsSubtreeTransactional,
getRuntimeConfig,
authenticate,
} from './server';
import { getOrFetchChunk } from './server_part4';

// --- ВЗВЕШЕННЫЙ ВЫБОР ПЛАГИНА (общий для загрузки и авто-хила) ---
function pickWeightedPlugin(slugs: string[], seed?: number): string {
const weighted = slugs.map((slug) => {
const pol = getServiceBalancerPolicy(slug);
const w = Math.max(1, pol.write_weight * roleScoreBonus(pol.role));
return { slug, w };
});
const total = weighted.reduce((s, x) => s + x.w, 0);
if (total <= 0) return slugs[0];
const cursor = seed !== undefined ? (seed * 2654435761 >>> 0) % Math.max(1, Math.round(total * 100)) : (weightedWriteCursor.value++ * 37) % Math.max(1, Math.round(total * 100));
let acc = 0;
for (const x of weighted) {
acc += x.w * 100;
if (cursor < acc) return x.slug;
}
return weighted[0].slug;
}

// --- ФОНОВЫЙ AUTO-REBALANCER (Self-Healing RAID + вызов finalizeRefs для VK) ---
let isRebalancerRunning = false;
export async function runAutoRebalanceOnce(): Promise<{ examined: number; healed: number; failed: number }> {
if (isRebalancerRunning) return { examined: 0, healed: 0, failed: 0 };
isRebalancerRunning = true;
let examined = 0, healed = 0, failed = 0;

const healedRefs: Array<{ refId: string; chunkIndex: number; pluginId: string; nodeId: string; meta: Record<string, any> }> = [];

try {
const { rows: weakChunks } = await pool.query(`
  SELECT c.id AS chunk_id, c.file_id, c.chunk_index, c.size_bytes, c.iv_hex, c.auth_tag_hex,
         v.name AS file_name, v.encrypted_dek, v.storage_policy,
         (c.tg_file_id IS NOT NULL) AS has_tg,
         COALESCE((
           SELECT array_agg(sp.slug)
           FROM plugin_chunk_refs r JOIN storage_plugins sp ON sp.id = r.plugin_id
           WHERE r.chunk_id = c.id
         ), ARRAY[]::text[]) AS existing_slugs
  FROM file_chunks c
  JOIN vfs_nodes v ON v.id = c.file_id
  WHERE v.type = 'file' AND v.status = 'ready' AND v.deleted_at IS NULL
    AND (
      (CASE WHEN c.tg_file_id IS NOT NULL THEN 1 ELSE 0 END +
       (SELECT COUNT(*) FROM plugin_chunk_refs r WHERE r.chunk_id = c.id)) <= 1
    )
  ORDER BY c.chunk_index, c.file_id
  LIMIT 60
`);

if (!weakChunks.length) return { examined: 0, healed: 0, failed: 0 };

    const availableSlugs = pluginEngine.getActivePluginSlugs().filter((s) => {
      const pol = getServiceBalancerPolicy(s);
      return !pol.only_fallback && !isServiceQuotaBlocked(s) && !isServiceFloodBlocked(s) && pol.write_weight > 0;
    });
    if (!availableSlugs.length) return { examined: 0, healed: 0, failed: 0 };

    let processed = 0;
    for (const c of weakChunks) {
      if (processed >= 12) break;
      const skip = await redis.get(`heal:skip:${c.chunk_id}`).catch(() => null);
      if (skip) continue;

      const existingSet = new Set(c.existing_slugs || []);
      const candidates = availableSlugs.filter((s) => !existingSet.has(s) && !isServiceFloodBlocked(s) && !isServiceQuotaBlocked(s));
      if (!candidates.length) continue;

      processed++;
      examined++;
      const targetSlug = pickWeightedPlugin(candidates, Number(c.chunk_index));
      try {
        const dek = Buffer.from(decryptString(c.encrypted_dek, MASTER_KEY), 'hex');
        const plain = await getOrFetchChunk({
          id: c.chunk_id, file_id: c.file_id, chunk_index: c.chunk_index,
          iv_hex: c.iv_hex, auth_tag_hex: c.auth_tag_hex, size_bytes: c.size_bytes,
        }, dek, false);

        const cipher = crypto.createCipheriv('aes-256-gcm', dek, Buffer.from(c.iv_hex, 'hex'));
        const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);

        const pm = await pluginEngine.uploadEncryptedChunk(targetSlug, encrypted, Number(c.chunk_index));
        const ins = await pool.query(
          `INSERT INTO plugin_chunk_refs (file_id, chunk_id, plugin_id, node_id, meta_json, size_bytes)
           VALUES ($1,$2,$3,$4,$5::jsonb,$6) ON CONFLICT (chunk_id, node_id) DO NOTHING RETURNING id`,
          [c.file_id, c.chunk_id, pm.pluginId, pm.nodeId, JSON.stringify(pm.meta), plain.length]
        );
        if (ins.rows[0]?.id) {
          healedRefs.push({
            refId: String(ins.rows[0].id),
            chunkIndex: Number(c.chunk_index),
            pluginId: pm.pluginId,
            nodeId: pm.nodeId,
            meta: pm.meta,
          });
        }
        await pool.query('UPDATE plugin_storage_nodes SET total_bytes = total_bytes + $1 WHERE id=$2', [plain.length, pm.nodeId]);
        addDailyUploadBytes(targetSlug, plain.length).catch(() => {});
        invalidateFileMeta(c.file_id);
        healed++;
        writeLog('INFO', 'UPLOAD', `[Auto-Heal] Чанк #${c.chunk_index} файла "${c.file_name}" восстановлен в ${targetSlug.toUpperCase()}`);
        await new Promise((r) => setTimeout(r, 1500));
      } catch (err: any) {
        failed++;
        const msg = String(err?.message || err);
        if (isQuotaError(msg)) markServiceQuotaBlocked(targetSlug, msg);
        if (isFloodControlError(msg)) markServiceFloodBlocked(targetSlug, msg);
        await redis.set(`heal:skip:${c.chunk_id}`, '1', 'EX', 12 * 3600).catch(() => {});
        writeLog('WARN', 'UPLOAD', `[Auto-Heal] Пауза 12ч для #${c.chunk_index} ("${c.file_name}"): ${msg}`);
      }
    }


if (healedRefs.length > 0) {
  await pluginEngine.finalizeRefs(healedRefs, async (refId, nextMeta) => {
    await pool.query('UPDATE plugin_chunk_refs SET meta_json = $1::jsonb WHERE id = $2', [JSON.stringify(nextMeta), refId]);
  });
}
} catch (e: any) {
writeLog('WARN', 'UPLOAD', `[Auto-Heal] Ошибка итерации: ${e.message}`);
} finally {
isRebalancerRunning = false;
}
return { examined, healed, failed };
}

export function registerServerPart2(app: FastifyInstance) {

// --- DELETE THUMBNAIL (работает и для файлов, и для папок) ---

app.delete('/api/files/:id/thumbnail', { preHandler: authenticate }, async (req: any, reply) => {
const node = (await pool.query(
'SELECT id FROM vfs_nodes WHERE id=$1 AND user_id=$2',
[req.params.id, req.user.id]
)).rows[0];
if (!node) return reply.code(404).send({ error: 'Объект не найден' });
await pool.query(
`DELETE FROM file_thumbnails t USING vfs_nodes v WHERE t.file_id = $1 AND v.id = t.file_id AND v.user_id = $2`,
[req.params.id, req.user.id]
);
await pool.query('UPDATE vfs_nodes SET has_thumb = false, updated_at = now() WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id]);
await redis.del(`thumb:${req.params.id}`, `thumb:meta:${req.params.id}`).catch(() => {});
invalidateFileMeta(req.params.id);
return { ok: true };
});

// --- UPLOAD С БАЛАНСИРОВКОЙ БЕЗ TELEGRAM КАК ОСНОВНОЙ ОПОРЫ ---
function decideTargets(pol: string, idx: number) {
const hasTg = tgEngine.hasNodes() && !isServiceQuotaBlocked('tg') && !isServiceFloodBlocked('tg');
const tgPol = getServiceBalancerPolicy('tg');
const activePlugins = pluginEngine.getActivePluginSlugs().filter((s) => !isServiceQuotaBlocked(s) && !isServiceFloodBlocked(s));

if (pol === 'tg_only') return { useTg: tgEngine.hasNodes(), pluginSlugs: [] as string[] };
if (pol === 'vk_only') return { useTg: false, pluginSlugs: pluginEngine.hasActiveNodesForSlug('vk') ? ['vk'] : [] };
if (pol === 'mx_only') return { useTg: false, pluginSlugs: pluginEngine.hasActiveNodesForSlug('matrix') ? ['matrix'] : [] };
if (pol === 'st_only') return { useTg: false, pluginSlugs: pluginEngine.hasActiveNodesForSlug('stoat') ? ['stoat'] : [] };
if (pol === 'no_tg') return { useTg: false, pluginSlugs: activePlugins };
if (pol === 'raid1_all') return { useTg: hasTg, pluginSlugs: activePlugins };

if (pol.startsWith('plugin:')) {
const slug = pol.slice('plugin:'.length);
return { useTg: false, pluginSlugs: pluginEngine.hasActiveNodesForSlug(slug) ? [slug] : [] };
}

const primaryPlugins = activePlugins.filter((s) => {
const p = getServiceBalancerPolicy(s);
return !p.only_fallback && p.write_weight > 0;
});
const fallbackPlugins = activePlugins.filter((s) => !primaryPlugins.includes(s));

if (pol === 'balanced') {
if (primaryPlugins.length > 0) {
  return { useTg: false, pluginSlugs: [pickWeightedPlugin(primaryPlugins, idx)] };
}
if (hasTg && !tgPol.only_fallback && tgPol.write_weight > 0) {
  return { useTg: true, pluginSlugs: [] as string[] };
}
if (fallbackPlugins.length > 0) {
  return { useTg: false, pluginSlugs: [fallbackPlugins[idx % fallbackPlugins.length]] };
}
if (hasTg) {
  return { useTg: true, pluginSlugs: [] as string[] };
}
return { useTg: false, pluginSlugs: [] as string[] };
}

const orderedPlugins = [...primaryPlugins].sort((a, b) => {
const pa = getServiceBalancerPolicy(a);
const pb = getServiceBalancerPolicy(b);
return (pb.write_weight * roleScoreBonus(pb.role)) - (pa.write_weight * roleScoreBonus(pa.role));
});

if (!tgPol.only_fallback) {
return { useTg: hasTg, pluginSlugs: orderedPlugins.length ? orderedPlugins : fallbackPlugins };
}

if (orderedPlugins.length >= 2) {
return { useTg: false, pluginSlugs: orderedPlugins };
}
if (orderedPlugins.length === 1) {
if (fallbackPlugins.length > 0) {
  return { useTg: false, pluginSlugs: [orderedPlugins[0], fallbackPlugins[0]] };
}
return { useTg: hasTg, pluginSlugs: orderedPlugins };
}
if (fallbackPlugins.length > 0) {
return { useTg: fallbackPlugins.length < 2 && hasTg, pluginSlugs: fallbackPlugins };
}
return { useTg: hasTg, pluginSlugs: [] as string[] };
}

app.post('/api/uploads/init', { preHandler: authenticate }, async (req: any, reply) => {
const { name, mimeType, sizeBytes, parentId, policy, repairFileId } = req.body || {};
if (!name || sizeBytes === undefined) return reply.code(400).send({ error: 'name и sizeBytes обязательны' });
const chosenPolicy = policy || getRuntimeConfig().default_policy;
const targets = decideTargets(chosenPolicy, 0);
if (!targets.useTg && !targets.pluginSlugs.length) {
return reply.code(400).send({ error: `Нет активных нод для политики "${chosenPolicy}"!` });
}
const size = Number(sizeBytes);

// --- REPAIR MODE: починка битых чанков существующего файла с ПК ---
if (repairFileId) {
const file = (await pool.query(
  `SELECT id, chunk_size_bytes, total_chunks, encrypted_dek FROM vfs_nodes WHERE id=$1 AND user_id=$2 AND type='file' AND deleted_at IS NULL`,
  [repairFileId, req.user.id]
)).rows[0];
if (!file) return reply.code(404).send({ error: 'Файл для починки не найден' });

// Считаем битые чанки: нет ни TG-зеркала, ни plugin-зеркала, или is_complete=false
const { rows: chunkRows } = await pool.query(
  `SELECT c.chunk_index, c.is_complete, c.tg_file_id, c.tg_node_id,
          (SELECT COUNT(*) FROM plugin_chunk_refs r WHERE r.chunk_id = c.id) AS plugin_refs
   FROM file_chunks c WHERE c.file_id = $1 ORDER BY c.chunk_index ASC`,
  [file.id]
);
const healthyIndices: number[] = [];
const brokenIndices: number[] = [];
for (const c of chunkRows) {
  const hasTg = Boolean(c.tg_file_id && c.tg_node_id);
  const hasPlugin = Number(c.plugin_refs) > 0;
  if (c.is_complete && (hasTg || hasPlugin)) healthyIndices.push(c.chunk_index);
  else brokenIndices.push(c.chunk_index);
}

// Чанков, которых вообще нет в БД (файл был загружен частично)
const presentSet = new Set(chunkRows.map((c) => c.chunk_index));
for (let i = 0; i < file.total_chunks; i++) {
  if (!presentSet.has(i)) brokenIndices.push(i);
}
brokenIndices.sort((a, b) => a - b);

if (!brokenIndices.length) {
  return reply.code(200).send({ uploadId: file.id, chunkSizeBytes: Number(file.chunk_size_bytes), totalChunks: file.total_chunks, uploadedIndices: healthyIndices, repairMode: true, allHealthy: true });
}

// Временно переводим в 'uploading' + форсируем raid1_all, чтобы chunk-handler
// разложил восстановленные чанки по ВСЕМ сервисам (оригинальная политика
// восстанавливается в /complete). Сохраняем оригинал в Redis на случай,
// если complete не случится — TTL 72ч.
    const origPolicy = (await pool.query('SELECT storage_policy FROM vfs_nodes WHERE id=$1', [file.id])).rows[0]?.storage_policy || 'raid1';
    await redis.set(`repair:origpolicy:${file.id}`, origPolicy, 'EX', 72 * 3600).catch(() => {});
    await pool.query(`UPDATE vfs_nodes SET storage_policy='raid1_all' WHERE id=$1`, [file.id]);
    invalidateFileMeta(file.id);
    writeLog('INFO', 'UPLOAD', `Починка "${name}": ${brokenIndices.length} битых чанков из ${file.total_chunks} (раскладка: все сервисы, политика ${origPolicy} будет восстановлена)`);
    return { uploadId: file.id, chunkSizeBytes: Number(file.chunk_size_bytes), totalChunks: file.total_chunks, uploadedIndices: healthyIndices, repairMode: true };

}

// --- ОБЫЧНАЯ ЗАГРУЗКА / ВОЗОБНОВЛЕНИЕ ---
const existing = await pool.query(
`SELECT id, chunk_size_bytes, total_chunks FROM vfs_nodes WHERE user_id=$1 AND name=$2 AND size_bytes=$3 AND status='uploading' AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1`,
[req.user.id, name, size]
);
if (existing.rows[0]) {
const up = existing.rows[0];
const done = await pool.query('SELECT chunk_index FROM file_chunks WHERE file_id = $1 AND is_complete = true', [up.id]);
const uploadedIndices = done.rows.map((r) => r.chunk_index);
writeLog('INFO', 'UPLOAD', `Возобновление "${name}" (${uploadedIndices.length}/${up.total_chunks} ч.)`);
return { uploadId: up.id, chunkSizeBytes: Number(up.chunk_size_bytes), totalChunks: up.total_chunks, uploadedIndices, resumed: true };
}
const chunkSizeBytes = Math.max(1, getRuntimeConfig().chunk_size_mb) * 1024 * 1024;
const totalChunks = Math.max(1, Math.ceil(size / chunkSizeBytes));
const encDek = encryptString(crypto.randomBytes(32).toString('hex'), MASTER_KEY);
const { rows } = await pool.query(
`INSERT INTO vfs_nodes (user_id, parent_id, type, name, mime_type, size_bytes, encrypted_dek, storage_policy, chunk_size_bytes, total_chunks, status)
 VALUES ($1,$2,'file',$3,$4,$5,$6,$7,$8,$9,'uploading') RETURNING id`,
[req.user.id, parentId || null, name, mimeType || 'application/octet-stream', size, encDek, chosenPolicy, chunkSizeBytes, totalChunks]
);
writeLog('INFO', 'UPLOAD', `Старт "${name}" (${(size / 1024 / 1024).toFixed(1)} МБ, ${totalChunks} ч., ${chosenPolicy})`);
return { uploadId: rows[0].id, chunkSizeBytes, totalChunks, uploadedIndices: [], resumed: false };
});

app.post('/api/uploads/:id/chunk/:index', { preHandler: authenticate }, async (req: any, reply) => {
const uploadId = req.params.id;

const idx = parseInt(req.params.index, 10);
const file = (await pool.query(`SELECT * FROM vfs_nodes WHERE id=$1 AND user_id=$2 AND status IN ('uploading', 'ready')`, [uploadId, req.user.id])).rows[0];
if (!file) return reply.code(404).send({ error: 'Сессия загрузки не найдена' });

const part = await req.file();
if (!part) return reply.code(400).send({ error: 'Чанк не передан' });

// ЖЁСТКИЙ ЛИМИТ РАЗМЕРА ЧАНКА до toBuffer(): иначе огромный запрос буферизуется
// целиком в RAM. Потолок = max(chunk_size сессии, 200 МБ) + 1 МБ запаса на
// multipart-обвязку (global multipart limit — 500 МБ).
const sessionChunkSize = Math.max(1, Number(file.chunk_size_bytes) || 16 * 1024 * 1024);
const MAX_CHUNK_BYTES = Math.min(500 * 1024 * 1024, Math.max(sessionChunkSize, 200 * 1024 * 1024) + 1024 * 1024);
if (part.file.truncated) {
return reply.code(413).send({ error: `Чанк #${idx} превышает лимит ${Math.round(MAX_CHUNK_BYTES / 1024 / 1024)} МБ` });
}
const declaredLen = Number(part.file.headers?.['content-length']);
if (Number.isFinite(declaredLen) && declaredLen > MAX_CHUNK_BYTES) {
return reply.code(413).send({ error: `Чанк #${idx}: ${declaredLen} Б превышает лимит ${MAX_CHUNK_BYTES} Б` });
}
const buf = await part.toBuffer();
if (buf.length > MAX_CHUNK_BYTES) {
return reply.code(413).send({ error: `Чанк #${idx}: ${buf.length} Б превышает лимит ${MAX_CHUNK_BYTES} Б` });
}

const lockKey = `${uploadId}:${idx}`;
const inFlight = inFlightChunkUploads.get(lockKey);
if (inFlight) {
try { return await inFlight; }
catch (e: any) { return reply.code(e.statusCode || 502).send({ error: e.message }); }
}

const task = (async () => {
const existingRow = (await pool.query('SELECT * FROM file_chunks WHERE file_id=$1 AND chunk_index=$2', [uploadId, idx])).rows[0];
if (existingRow?.is_complete) return { ok: true, skipped: true };

const { useTg, pluginSlugs } = decideTargets(file.storage_policy || 'raid1', idx);
if (!useTg && !pluginSlugs.length) {
  const e: any = new Error('Нет активных нод для загрузки!');
  e.statusCode = 503; throw e;
}

let existingPluginIds = new Set<string>();
if (existingRow?.id) {
  const refs = await pool.query('SELECT plugin_id FROM plugin_chunk_refs WHERE chunk_id=$1', [existingRow.id]);
  existingPluginIds = new Set(refs.rows.map((r) => String(r.plugin_id)));
}

const needTg = useTg && !(existingRow?.tg_file_id);
const needPlugins = pluginSlugs.filter((slug) => {
  const p = pluginEngine.getPluginBySlug(slug);
  return p && !existingPluginIds.has(p.id);
});

if (!needTg && !needPlugins.length) {
  if (existingRow?.id) await pool.query('UPDATE file_chunks SET is_complete=true WHERE id=$1', [existingRow.id]);
  return { ok: true, skipped: true };
}

const dek = Buffer.from(decryptString(file.encrypted_dek, MASTER_KEY), 'hex');
let encrypted: Buffer, ivHex: string, authTagHex: string;
if (existingRow?.iv_hex) {
  ivHex = existingRow.iv_hex;
  const cipher = crypto.createCipheriv('aes-256-gcm', dek, Buffer.from(ivHex, 'hex'));
  encrypted = Buffer.concat([cipher.update(buf), cipher.final()]);
  authTagHex = cipher.getAuthTag().toString('hex');
} else {
  ({ encrypted, ivHex, authTagHex } = encryptBuffer(buf, dek));
}

const [tgRes, ...plResults] = await Promise.allSettled([
  needTg ? applyTgThrottle().then(() => tgEngine.uploadEncryptedChunk(encrypted, idx)) : Promise.resolve(null),
  ...needPlugins.map((slug) => pluginEngine.uploadEncryptedChunk(slug, encrypted, idx)),
]);

const errors: string[] = [];
const tgMeta = tgRes.status === 'fulfilled'
  ? tgRes.value
  : (errors.push(`TG: ${tgRes.reason?.message}`),
     isQuotaError(tgRes.reason?.message) && markServiceQuotaBlocked('tg', tgRes.reason?.message),
     isFloodControlError(tgRes.reason?.message) && markServiceFloodBlocked('tg', tgRes.reason?.message),
     null);

const pluginMetas: Array<{ slug: string; pm: any }> = [];
plResults.forEach((r, i) => {
  const slug = needPlugins[i];
  if (r.status === 'fulfilled' && r.value) pluginMetas.push({ slug, pm: r.value });
  else if (r.status === 'rejected') {
    const msg = String(r.reason?.message || 'upload failed');
    if (isQuotaError(msg)) markServiceQuotaBlocked(slug, msg);
    if (isFloodControlError(msg)) markServiceFloodBlocked(slug, msg);
    errors.push(`${slug}: ${msg}`);
  }
});

// Запись успешных зеркал чанка в БД — атомарно (одна транзакция):
// при частичном сбое allSettled фиксируются только реально загруженные зеркала
// (is_complete=false), а при сбое самой записи — ROLLBACK, и БД не расходится
// с Telegram/плагинами (остаточные объекты в облаках добираются ретраями/репликацией).
let chunkRowId: string | null = existingRow?.id || null;
if (tgMeta || pluginMetas.length) {
  const allDone = errors.length === 0;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: upserted } = await client.query(
      `INSERT INTO file_chunks (file_id, chunk_index, size_bytes, iv_hex, auth_tag_hex, tg_node_id, tg_file_id, tg_message_id, is_complete, last_error)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (file_id, chunk_index) DO UPDATE SET
         tg_node_id = COALESCE(file_chunks.tg_node_id, EXCLUDED.tg_node_id),
         tg_file_id = COALESCE(file_chunks.tg_file_id, EXCLUDED.tg_file_id),
         tg_message_id = COALESCE(file_chunks.tg_message_id, EXCLUDED.tg_message_id),
         is_complete = EXCLUDED.is_complete,
         last_error = EXCLUDED.last_error
       RETURNING id`,
      [uploadId, idx, buf.length, ivHex, authTagHex, tgMeta?.tgNodeId || null, tgMeta?.tgFileId || null, tgMeta?.tgMessageId || null, allDone, allDone ? null : errors.join(' | ').slice(0, 2000)]
    );
    chunkRowId = upserted[0]?.id || chunkRowId;

    if (tgMeta) {
      await client.query('UPDATE tg_storage_nodes SET total_bytes = total_bytes + $1 WHERE id=$2', [buf.length, tgMeta.tgNodeId]);
      addDailyUploadBytes('tg', buf.length).catch(() => {});
    }
    if (chunkRowId) {
      for (const { slug, pm } of pluginMetas) {
        await client.query(
          'INSERT INTO plugin_chunk_refs (file_id, chunk_id, plugin_id, node_id, meta_json, size_bytes) VALUES ($1,$2,$3,$4,$5::jsonb,$6) ON CONFLICT (chunk_id, node_id) DO NOTHING',
          [uploadId, chunkRowId, pm.pluginId, pm.nodeId, JSON.stringify(pm.meta), buf.length]
        );
        await client.query('UPDATE plugin_storage_nodes SET total_bytes = total_bytes + $1 WHERE id=$2', [buf.length, pm.nodeId]);
        addDailyUploadBytes(slug, buf.length).catch(() => {});
      }
    }
    await client.query('COMMIT');
  } catch (dbErr: any) {
    await client.query('ROLLBACK').catch(() => {});
    writeLog('ERROR', 'UPLOAD', `Сбой записи чанка #${idx} (ROLLBACK): ${dbErr?.message || dbErr}`);
    const e: any = new Error(`Чанк #${idx}: сбой записи в БД, откат выполнен`);
    e.statusCode = 500;
    throw e;
  } finally {
    client.release();
  }
  invalidateFileMeta(uploadId);
}

// Частичный сбой загрузки чанка: БД уже консистентна (is_complete=false, только
// успешные зеркала). Если у чанка осталось хотя бы одно живое зеркало — не мучаем
// клиента ретраями (иначе repair-цикл нонстопом долбит единственный рабочий
// сервис, например VK): отдаём 200, недостающие зеркала доберёт auto-rebalance.
// 502 оставляем только когда чанк не сохранился никуда.
if (errors.length) {
  writeLog('WARN', 'UPLOAD', `Частичный сбой чанка #${idx} файла ${uploadId}: ${errors.join(' | ')}`);
  const { rows: finalRow } = await pool.query(
    `SELECT c.tg_file_id, c.tg_node_id, (SELECT COUNT(*) FROM plugin_chunk_refs r WHERE r.chunk_id = c.id)::int AS plugin_refs
     FROM file_chunks c WHERE c.id = $1`,
    [chunkRowId]
  );
  const fr = finalRow[0];
  const hasMirror = Boolean(fr && ((fr.tg_file_id && fr.tg_node_id) || Number(fr.plugin_refs) > 0));
  if (hasMirror) {
    writeLog('INFO', 'UPLOAD', `Чанк #${idx}: частичный сбой, но зеркало есть — клиент не ретраит, хил доберёт остальное`);
    return { ok: true, chunkIndex: idx, partial: true, errors };
  }
  const e: any = new Error(`Чанк #${idx}: ${errors.join(' | ')}`);
  e.statusCode = 502;
  throw e;
}
return { ok: true, chunkIndex: idx };
})();

inFlightChunkUploads.set(lockKey, task);
try {
return await task;
} catch (e: any) {
return reply.code(e.statusCode || 502).send({ error: e.message || 'Chunk upload failed' });
} finally {
inFlightChunkUploads.delete(lockKey);
}
});

app.post('/api/uploads/:id/complete', { preHandler: authenticate }, async (req: any, reply) => {
const uploadId = req.params.id;
const file = (await pool.query('SELECT * FROM vfs_nodes WHERE id=$1 AND user_id=$2', [uploadId, req.user.id])).rows[0];
if (!file) return reply.code(404).send({ error: 'Файл не найден' });
const { rows: allChunks } = await pool.query('SELECT * FROM file_chunks WHERE file_id=$1 ORDER BY chunk_index ASC', [uploadId]);
if (allChunks.length < file.total_chunks) return reply.code(400).send({ error: `Загружены не все чанки (${allChunks.length}/${file.total_chunks})` });

// Repair-режим: восстанавливаем оригинальную storage_policy файла
const repairOrig = await redis.get(`repair:origpolicy:${uploadId}`).catch(() => null);
if (repairOrig) {
await redis.del(`repair:origpolicy:${uploadId}`).catch(() => {});
if (repairOrig !== file.storage_policy) {
  await pool.query('UPDATE vfs_nodes SET storage_policy=$1 WHERE id=$2', [repairOrig, uploadId]);
  file.storage_policy = repairOrig;
  writeLog('INFO', 'UPLOAD', `Починка завершена: политика "${repairOrig}" восстановлена`);
}
}

const { rows: plRefs } = await pool.query(
`SELECT r.id, r.chunk_id, r.plugin_id, r.node_id, r.meta_json, c.chunk_index
 FROM plugin_chunk_refs r JOIN file_chunks c ON c.id = r.chunk_id
 WHERE r.file_id = $1 ORDER BY c.chunk_index ASC`,
[uploadId]
);
const hasPlugin = new Set(plRefs.map((r) => String(r.chunk_id)));
const valid = allChunks.filter((c) => (c.tg_file_id && c.tg_node_id) || hasPlugin.has(String(c.id)));
if (valid.length < file.total_chunks) return reply.code(400).send({ error: `Не все чанки привязаны (${valid.length}/${file.total_chunks})` });

if (plRefs.length > 0) {
await pluginEngine.finalizeRefs(
  plRefs.map((r) => ({ refId: String(r.id), chunkIndex: Number(r.chunk_index), pluginId: String(r.plugin_id), nodeId: String(r.node_id), meta: r.meta_json || {} })),
  async (refId, nextMeta) => { await pool.query('UPDATE plugin_chunk_refs SET meta_json = $1::jsonb WHERE id = $2', [JSON.stringify(nextMeta), refId]); }
);
}

await pool.query(`UPDATE vfs_nodes SET status='ready', updated_at=now() WHERE id=$1`, [uploadId]);
await pool.query("INSERT INTO analytics_events (user_id, event_type, bytes) VALUES ($1,'upload',$2)", [req.user.id, Number(file.size_bytes)]);
invalidateFileMeta(uploadId);

const sec = Math.max(0.1, (Date.now() - new Date(file.created_at).getTime()) / 1000);
const mb = (Number(file.size_bytes) / 1024 / 1024).toFixed(2);
const avgMbps = ((Number(file.size_bytes) / 1024 / 1024) / sec).toFixed(1);
writeLog('INFO', 'UPLOAD', `Готово "${file.name}": ${mb} МБ (${allChunks.length} ч.) за ${sec.toFixed(1)}с (${avgMbps} МБ/с)`);
return { ok: true, id: uploadId };
});

app.get('/api/uploads/pending', { preHandler: authenticate }, async (req: any) => {
const { rows } = await pool.query(
`SELECT v.id, v.name, v.size_bytes, v.total_chunks, v.created_at, COUNT(c.id) FILTER (WHERE c.is_complete)::int AS done_chunks
 FROM vfs_nodes v LEFT JOIN file_chunks c ON c.file_id = v.id
 WHERE v.user_id=$1 AND v.status='uploading' AND v.deleted_at IS NULL GROUP BY v.id ORDER BY v.created_at DESC`,
[req.user.id]
);
return rows.map((r) => ({ ...r, size_bytes: Number(r.size_bytes) }));
});

app.delete('/api/uploads/:id', { preHandler: authenticate }, async (req: any, reply) => {
const file = (await pool.query(
`SELECT id FROM vfs_nodes WHERE id=$1 AND user_id=$2 AND status='uploading' AND deleted_at IS NULL`,
[req.params.id, req.user.id]
)).rows[0];
if (!file) return reply.code(404).send({ error: 'Сессия загрузки не найдена' });

// Атомарно: purge чанков из облаков + каскадный DELETE vfs_nodes в одной транзакции.
// При сбое — ROLLBACK, сессия остаётся живой и отмену можно повторить.
await deleteVfsSubtreeTransactional([req.params.id]);
writeLog('INFO', 'UPLOAD', `Отменена и очищена загрузка ${req.params.id}`);
return { ok: true };
});

// --- REPLICATION: ПРЕД-ПОДСЧЁТ ПРОПУСКОВ ЗА 0 МС + FAN-OUT МУЛЬТИ-РЕПЛИКАЦИЯ ---
async function replicateFileInBackground(job: ReplicationJob, chunkRows: any[], dek: Buffer, concurrency: number) {
const t0 = Date.now();
try {
const isTg = job.target === 'tg';
const slug = isTg ? '' : job.target.slice('plugin:'.length);
const targetPlugin = isTg ? null : pluginEngine.getPluginBySlug(slug);

let existingPluginRefs = new Set<string>();
if (targetPlugin) {
  const { rows } = await pool.query('SELECT chunk_id FROM plugin_chunk_refs WHERE file_id = $1 AND plugin_id = $2', [job.fileId, targetPlugin.id]);
  existingPluginRefs = new Set(rows.map((r) => String(r.chunk_id)));
}

// Сразу считаем все пропуски ДО старта потоков
const pendingChunks = chunkRows.filter((c) => !(isTg ? Boolean(c.tg_file_id && c.tg_node_id) : existingPluginRefs.has(String(c.id))));
job.skippedChunks = chunkRows.length - pendingChunks.length;
job.doneChunks = job.skippedChunks;

const failedChunks: number[] = [];
let lastChunkErr = '';
let cursor = 0;

    const worker = async () => {
      while (cursor < pendingChunks.length) {
        if (job.cancelled) return;
        const c = pendingChunks[cursor++];

        try {
          const plain = await getOrFetchChunk(c, dek);
          if (job.cancelled) return;

          const cipher = crypto.createCipheriv('aes-256-gcm', dek, Buffer.from(c.iv_hex, 'hex'));
          const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
                   if (isTg) {
            await applyTgThrottle();
            const tgMeta = await tgEngine.uploadEncryptedChunk(encrypted, c.chunk_index);
            await pool.query('UPDATE file_chunks SET tg_node_id=$1, tg_file_id=$2, tg_message_id=$3 WHERE id=$4', [tgMeta.tgNodeId, tgMeta.tgFileId, tgMeta.tgMessageId, c.id]);
            await pool.query('UPDATE tg_storage_nodes SET total_bytes = total_bytes + $1 WHERE id=$2', [plain.length, tgMeta.tgNodeId]);
            addDailyUploadBytes('tg', plain.length).catch(() => {});
          } else {
            const pm = await pluginEngine.uploadEncryptedChunk(slug, encrypted, c.chunk_index);
            await pool.query(
              `INSERT INTO plugin_chunk_refs (file_id, chunk_id, plugin_id, node_id, meta_json, size_bytes)
               VALUES ($1,$2,$3,$4,$5::jsonb,$6) ON CONFLICT (chunk_id, node_id) DO NOTHING`,
              [job.fileId, c.id, pm.pluginId, pm.nodeId, JSON.stringify(pm.meta), plain.length]
            );
            await pool.query('UPDATE plugin_storage_nodes SET total_bytes = total_bytes + $1 WHERE id=$2', [plain.length, pm.nodeId]);
            addDailyUploadBytes(slug, plain.length).catch(() => {});
          }
          job.doneChunks++;
        } catch (chunkErr: any) {
          failedChunks.push(Number(c.chunk_index));
          lastChunkErr = String(chunkErr?.message || chunkErr);
          writeLog('WARN', 'UPLOAD', `Репликация "${job.fileName}" → ${job.targetLabel}: пропуск чанка #${c.chunk_index} (${lastChunkErr})`);
        }
      }
    };


if (pendingChunks.length > 0) {
  await Promise.all(Array.from({ length: Math.min(concurrency, pendingChunks.length) }, () => worker()));
}

if (job.cancelled) {
  job.status = 'cancelled'; job.expiresAt = Date.now() + 60_000;
  writeLog('WARN', 'UPLOAD', `Репликация "${job.fileName}" → ${job.targetLabel} отменена (${job.doneChunks}/${job.totalChunks})`);
  return;
}

if (targetPlugin) {
  const { rows: allTargetRefs } = await pool.query(
    `SELECT r.id, r.plugin_id, r.node_id, r.meta_json, c.chunk_index
     FROM plugin_chunk_refs r JOIN file_chunks c ON c.id = r.chunk_id
     WHERE r.file_id = $1 AND r.plugin_id = $2 ORDER BY c.chunk_index ASC`,
    [job.fileId, targetPlugin.id]
  );
  if (allTargetRefs.length > 0) {
    await pluginEngine.finalizeRefs(
      allTargetRefs.map((r) => ({ refId: String(r.id), chunkIndex: Number(r.chunk_index), pluginId: String(r.plugin_id), nodeId: String(r.node_id), meta: r.meta_json || {} })),
      async (refId, nextMeta) => { await pool.query('UPDATE plugin_chunk_refs SET meta_json = $1::jsonb WHERE id = $2', [JSON.stringify(nextMeta), refId]); }
    );
  }
}

invalidateFileMeta(job.fileId);
const totalBytes = chunkRows.reduce((s, c) => s + Number(c.size_bytes || 0), 0);
const sec = Math.max(0.1, (Date.now() - t0) / 1000);
const mb = (totalBytes / 1024 / 1024).toFixed(2);
const mbps = ((totalBytes / 1024 / 1024) / sec).toFixed(1);
const attempted = pendingChunks.length;

    if (failedChunks.length > 0 && failedChunks.length >= attempted) {
      job.status = 'error';
      job.error = `${lastChunkErr} (все ${failedChunks.length} ч.)`;
      job.expiresAt = Date.now() + 180_000;
      writeLog('ERROR', 'UPLOAD', `Ошибка репликации "${job.fileName}" → ${job.targetLabel}: ${job.error}`);
    } else if (failedChunks.length > 0) {
      job.status = 'error';
      job.error = `Пропущено ${failedChunks.length} ч. (#${failedChunks.slice(0, 6).join(', #')}${failedChunks.length > 6 ? '…' : ''}): ${lastChunkErr}`;
      job.expiresAt = Date.now() + 300_000;
      writeLog('WARN', 'UPLOAD', `Репликация "${job.fileName}" → ${job.targetLabel} не завершена (${job.doneChunks}/${job.totalChunks}): ${job.error}`);
    } else {
      job.status = 'done';
      job.expiresAt = Date.now() + 300_000;
      writeLog('INFO', 'UPLOAD', `Репликация "${job.fileName}" → ${job.targetLabel} готова: ${mb} МБ за ${sec.toFixed(1)}с (${mbps} МБ/с)`);
    }
 } catch (e: any) {
    if (job.cancelled) { job.status = 'cancelled'; job.expiresAt = Date.now() + 60_000; return; }
    job.status = 'error';
    job.error = e.message;
    job.expiresAt = Date.now() + 180_000;
    writeLog('ERROR', 'UPLOAD', `Ошибка репликации "${job.fileName}" → ${job.targetLabel}: ${e.message}`);
  }
}


// Единая Fan-out мульти-репликация: каждый недостающий чанк качается с облака РОВНО 1 РАЗ и раздаётся всем выбранным целям
async function replicateMultiInBackground(
job: ReplicationJob,
targets: string[],
chunkRows: any[],
dek: Buffer,
concurrency: number
) {
const t0 = Date.now();
try {
const targetSpecs = targets.map((t) => {
  const isTg = t === 'tg';
  const slug = isTg ? '' : t.slice('plugin:'.length);
  const plugin = isTg ? null : pluginEngine.getPluginBySlug(slug);
  return { target: t, isTg, slug, plugin, existing: new Set<string>() };
});

for (const sp of targetSpecs) {
  if (sp.plugin) {
    const { rows } = await pool.query('SELECT chunk_id FROM plugin_chunk_refs WHERE file_id = $1 AND plugin_id = $2', [job.fileId, sp.plugin.id]);
    sp.existing = new Set(rows.map((r) => String(r.chunk_id)));
  }
}

const pending = chunkRows.filter((c) =>
  targetSpecs.some((sp) => (sp.isTg ? !(c.tg_file_id && c.tg_node_id) : !sp.existing.has(String(c.id))))
);
job.skippedChunks = chunkRows.length - pending.length;
job.doneChunks = job.skippedChunks;

const failedChunks: number[] = [];
let lastErr = '';
let cursor = 0;

    const worker = async () => {
      while (cursor < pending.length) {
        if (job.cancelled) return;
        const c = pending[cursor++];
        const needSpecs = targetSpecs.filter((sp) =>
          sp.isTg ? !(c.tg_file_id && c.tg_node_id) : !sp.existing.has(String(c.id))
        );
        if (!needSpecs.length) { job.doneChunks++; continue; }

        try {
          const plain = await getOrFetchChunk(c, dek);
          if (job.cancelled) return;
          const cipher = crypto.createCipheriv('aes-256-gcm', dek, Buffer.from(c.iv_hex, 'hex'));
          const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);

          const results = await Promise.allSettled(needSpecs.map(async (sp) => {
            if (sp.isTg) {
              await applyTgThrottle();
              const tgMeta = await tgEngine.uploadEncryptedChunk(encrypted, c.chunk_index);
              await pool.query('UPDATE file_chunks SET tg_node_id=$1, tg_file_id=$2, tg_message_id=$3 WHERE id=$4', [tgMeta.tgNodeId, tgMeta.tgFileId, tgMeta.tgMessageId, c.id]);
              await pool.query('UPDATE tg_storage_nodes SET total_bytes = total_bytes + $1 WHERE id=$2', [plain.length, tgMeta.tgNodeId]);
              addDailyUploadBytes('tg', plain.length).catch(() => {});
            } else {
              const pm = await pluginEngine.uploadEncryptedChunk(sp.slug, encrypted, c.chunk_index);
              await pool.query(
                `INSERT INTO plugin_chunk_refs (file_id, chunk_id, plugin_id, node_id, meta_json, size_bytes)
                 VALUES ($1,$2,$3,$4,$5::jsonb,$6) ON CONFLICT (chunk_id, node_id) DO NOTHING`,
                [job.fileId, c.id, pm.pluginId, pm.nodeId, JSON.stringify(pm.meta), plain.length]
              );
              await pool.query('UPDATE plugin_storage_nodes SET total_bytes = total_bytes + $1 WHERE id=$2', [plain.length, pm.nodeId]);
              addDailyUploadBytes(sp.slug, plain.length).catch(() => {});
            }
          }));

          const bad = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
          if (bad.length === results.length) throw bad[0].reason;
          job.doneChunks++;
        } catch (err: any) {
          failedChunks.push(Number(c.chunk_index));
          lastErr = String(err?.message || err);
        }
      }
    };


if (pending.length > 0) {
  await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, () => worker()));
}

if (job.cancelled) {
  job.status = 'cancelled'; job.expiresAt = Date.now() + 60_000;
  return;
}

for (const sp of targetSpecs) {
  if (!sp.plugin) continue;
  const { rows: allTargetRefs } = await pool.query(
    `SELECT r.id, r.plugin_id, r.node_id, r.meta_json, c.chunk_index
     FROM plugin_chunk_refs r JOIN file_chunks c ON c.id = r.chunk_id
     WHERE r.file_id = $1 AND r.plugin_id = $2 ORDER BY c.chunk_index ASC`,
    [job.fileId, sp.plugin.id]
  );
  if (allTargetRefs.length > 0) {
    await pluginEngine.finalizeRefs(
      allTargetRefs.map((r) => ({ refId: String(r.id), chunkIndex: Number(r.chunk_index), pluginId: String(r.plugin_id), nodeId: String(r.node_id), meta: r.meta_json || {} })),
      async (refId, nextMeta) => { await pool.query('UPDATE plugin_chunk_refs SET meta_json = $1::jsonb WHERE id = $2', [JSON.stringify(nextMeta), refId]); }
    );
  }
}

invalidateFileMeta(job.fileId);
const sec = Math.max(0.1, (Date.now() - t0) / 1000);
    if (failedChunks.length > 0 && failedChunks.length >= pending.length) {
      job.status = 'error'; job.error = lastErr; job.expiresAt = Date.now() + 180_000;
    } else if (failedChunks.length > 0) {
      job.status = 'error';
      job.error = `Пропущено ${failedChunks.length} ч. (#${failedChunks.slice(0, 6).join(', #')}${failedChunks.length > 6 ? '…' : ''}): ${lastErr}`;
      job.expiresAt = Date.now() + 300_000;
    } else {
      job.status = 'done'; job.expiresAt = Date.now() + 300_000;
      writeLog('INFO', 'UPLOAD', `Мульти-репликация "${job.fileName}" → ${job.targetLabel} готова за ${sec.toFixed(1)}с`);
    }
  } catch (e: any) {
    if (job.cancelled) { job.status = 'cancelled'; job.expiresAt = Date.now() + 60_000; return; }
    job.status = 'error';
    job.error = e.message;
    job.expiresAt = Date.now() + 180_000;
  }
}


app.post('/api/files/:id/replicate', { preHandler: authenticate }, async (req: any, reply) => {
const { target = '', concurrency = 2 } = req.body || {};
const file = (await pool.query(`SELECT * FROM vfs_nodes WHERE id=$1 AND user_id=$2 AND type='file' AND status='ready'`, [req.params.id, req.user.id])).rows[0];
if (!file) return reply.code(404).send({ error: 'Файл не найден или ещё не завершена загрузка' });

let targetLabel = target;
if (target === 'tg') {
if (!tgEngine.hasNodes()) return reply.code(400).send({ error: 'Нет активных Telegram нод' });
targetLabel = 'Telegram';
} else if (String(target).startsWith('plugin:')) {
const slug = String(target).slice('plugin:'.length);
const p = pluginEngine.getPluginBySlug(slug);
if (!p || !pluginEngine.hasActiveNodesForSlug(slug)) return reply.code(400).send({ error: `Нет активных нод для сервиса "${slug}"` });
targetLabel = `${p.name} (${p.badge})`;
} else return reply.code(400).send({ error: 'Укажите целевой сервис (target)' });

for (const j of replicationJobs.values()) {
if (j.fileId === file.id && j.target === target && j.status === 'running') return { jobId: j.id };
}

const chunkRows = (await pool.query('SELECT * FROM file_chunks WHERE file_id=$1 ORDER BY chunk_index ASC', [file.id])).rows;
if (!chunkRows.length) return reply.code(400).send({ error: 'У файла отсутствуют чанки' });

const dek = Buffer.from(decryptString(file.encrypted_dek, MASTER_KEY), 'hex');
const conc = Math.max(1, Math.min(4, Number(concurrency) || 2));
const jobId = crypto.randomUUID();
const job: ReplicationJob = {
id: jobId, fileId: file.id, userId: req.user.id, fileName: file.name, target, targetLabel,
totalChunks: chunkRows.length, doneChunks: 0, skippedChunks: 0, status: 'running', expiresAt: Date.now() + 3600_000,
};
replicationJobs.set(jobId, job);

writeLog('INFO', 'UPLOAD', `Запущена репликация "${file.name}" → ${targetLabel} (${chunkRows.length} ч., потоков: ${conc})`);
replicateFileInBackground(job, chunkRows, dek, conc);
return { jobId };
});

app.post('/api/files/:id/replicate-multi', { preHandler: authenticate }, async (req: any, reply) => {
const targets: string[] = Array.isArray(req.body?.targets) ? req.body.targets.filter(Boolean) : [];
const concurrency = Math.max(1, Math.min(4, Number(req.body?.concurrency) || 2));
if (!targets.length) return reply.code(400).send({ error: 'Выберите хотя бы один сервис' });

const file = (await pool.query(`SELECT * FROM vfs_nodes WHERE id=$1 AND user_id=$2 AND type='file' AND status='ready'`, [req.params.id, req.user.id])).rows[0];
if (!file) return reply.code(404).send({ error: 'Файл не найден' });
const chunkRows = (await pool.query('SELECT * FROM file_chunks WHERE file_id=$1 ORDER BY chunk_index ASC', [file.id])).rows;
if (!chunkRows.length) return reply.code(400).send({ error: 'У файла отсутствуют чанки' });

const labels = targets.map((t) => (t === 'tg' ? 'TG' : pluginEngine.getPluginBySlug(t.slice(7))?.badge || t));
const dek = Buffer.from(decryptString(file.encrypted_dek, MASTER_KEY), 'hex');
const jobId = crypto.randomUUID();
const job: ReplicationJob = {
id: jobId, fileId: file.id, userId: req.user.id, fileName: file.name,
target: `multi:${targets.join(',')}`, targetLabel: labels.join(' + '),
totalChunks: chunkRows.length, doneChunks: 0, skippedChunks: 0, status: 'running', expiresAt: Date.now() + 3600_000,
};
replicationJobs.set(jobId, job);
writeLog('INFO', 'UPLOAD', `Запущена мульти-репликация "${file.name}" → ${job.targetLabel} (${chunkRows.length} ч.)`);
replicateMultiInBackground(job, targets, chunkRows, dek, concurrency);
return { jobId };
});

app.get('/api/replications', { preHandler: authenticate }, async (req: any) => {
const list: any[] = [];
for (const j of replicationJobs.values()) {
if (j.userId !== req.user.id) continue;
list.push({
  id: j.id, fileId: j.fileId, fileName: j.fileName, target: j.target, targetLabel: j.targetLabel,
  totalChunks: j.totalChunks, doneChunks: j.doneChunks, skippedChunks: j.skippedChunks,
  pct: j.totalChunks ? Math.round((j.doneChunks / j.totalChunks) * 100) : 100, status: j.status, error: j.error,
});
}
return list;
});

app.delete('/api/replications/:jobId', { preHandler: authenticate }, async (req: any) => {
const job = replicationJobs.get(req.params.jobId);
if (!job || job.userId !== req.user.id) return { ok: true };
if (job.status === 'running') { job.cancelled = true; job.status = 'cancelled'; job.expiresAt = Date.now() + 30_000; }
else replicationJobs.delete(req.params.jobId);
return { ok: true };
});

app.post('/api/rebalance/run', { preHandler: authenticate }, async () => {
return await runAutoRebalanceOnce();
});
}

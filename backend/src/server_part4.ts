// --- server_part4: продолжение server.ts (VFS LIST/TAGS/FOLDERS + THUMBNAILS + SMART MULTI-MIRROR STREAMING) ---
import type { FastifyInstance } from 'fastify';
import crypto from 'crypto';
import { decryptBuffer, encryptBuffer, safeJsonParse } from './core';
import {
  MASTER_KEY, pool, redis,
  tgEngine, pluginEngine,
  writeLog, getConfig,
  authenticate,
  invalidateFileMeta,
  MAX_THUMB_BYTES, THUMB_REDIS_TTL_SEC,
  l1Get, l1Set, bumpRedisHits,
  pushStreamEvent,
  activeMirrorAttempts,
  inFlightFetches,
  recordNodeError,
  recordNodeDownloadMetrics,
  isPermanentHttpError,
  nodeInFlightDownloads, nodeSpeedMbps, nodeLatencyMs, nodeErrorStreak,
  getServiceBalancerPolicy,
} from './server';

function normalizeTags(raw: any): string[] {
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of arr) {
    const clean = String(item || '').trim().toLowerCase().replace(/^#+/, '').replace(/\s+/g, ' ').slice(0, 40);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 30) break;
  }
  return out;
}

export function registerServerPart4(app: FastifyInstance) {

// --- VFS: ЧЕСТНЫЕ БЕЙДЖИ ПОКРЫТИЯ, ТЕГИ, ПОИСК, ПЕРЕМЕЩЕНИЕ ---
app.get('/api/files', { preHandler: authenticate }, async (req: any) => {
  const { parentId = null, search = '', tags = '', tag = '', scope = '' } = req.query;
  const trash = req.query.trash === 'true';
  const filterTags = normalizeTags(tags || tag);
  const params: any[] = [req.user.id];

  let sql = `
    SELECT v.*,
      COUNT(c.id)::int AS chunks_count,
      BOOL_OR(c.tg_file_id IS NOT NULL) AS has_tg,
      COUNT(c.id) FILTER (WHERE c.tg_file_id IS NOT NULL)::int AS tg_chunks,
      COUNT(*) FILTER (
        WHERE v.type = 'file' AND c.id IS NOT NULL AND (
          (CASE WHEN c.tg_file_id IS NOT NULL THEN 1 ELSE 0 END) +
          (SELECT COUNT(*) FROM plugin_chunk_refs pcr2 WHERE pcr2.chunk_id = c.id)
        ) <= 1
      )::int AS single_chunks,
      COALESCE((
        SELECT json_agg(t) FROM (
          SELECT sp.slug, sp.badge, sp.color, COUNT(DISTINCT pcr.chunk_id)::int AS chunks
          FROM plugin_chunk_refs pcr JOIN storage_plugins sp ON sp.id = pcr.plugin_id
          WHERE pcr.file_id = v.id
          GROUP BY sp.id, sp.slug, sp.badge, sp.color
        ) t
      ), '[]'::json) AS plugin_badges
    FROM vfs_nodes v LEFT JOIN file_chunks c ON c.file_id = v.id
    WHERE v.user_id = $1 AND (v.status IS NULL OR v.status = 'ready')
  `;

  if (trash) {
    sql += ' AND v.deleted_at IS NOT NULL';
  } else {
    sql += ' AND v.deleted_at IS NULL';
    const hasSearch = Boolean(String(search).trim());
    if (hasSearch) {
      params.push(`%${String(search).trim()}%`);
      const pIdx = params.length;
      sql += ` AND (v.name ILIKE $${pIdx} OR v.description ILIKE $${pIdx} OR EXISTS (SELECT 1 FROM unnest(v.tags) t WHERE t ILIKE $${pIdx}))`;
    }
    if (filterTags.length > 0) {
      params.push(filterTags);
      sql += ` AND v.tags @> $${params.length}::text[]`;
    }
    if ((!hasSearch && filterTags.length === 0) || scope === 'folder') {
      if (parentId) { params.push(parentId); sql += ` AND v.parent_id = $${params.length}`; }
      else sql += ' AND v.parent_id IS NULL';
    }
  }

  sql += ' GROUP BY v.id ORDER BY v.type DESC, v.created_at DESC';
  const { rows } = await pool.query(sql, params);
  return rows.map((r) => ({
    ...r,
    size_bytes: Number(r.size_bytes),
    tags: Array.isArray(r.tags) ? r.tags : [],
    description: r.description || '',
    watch_position_sec: Number(r.watch_position_sec || 0),
    tg_chunks: Number(r.tg_chunks || 0),
    single_chunks: Number(r.single_chunks || 0),
  }));
});

app.get('/api/tags', { preHandler: authenticate }, async (req: any) => {
  const { rows } = await pool.query(
    `SELECT t AS tag, COUNT(*)::int AS count
     FROM vfs_nodes v, unnest(v.tags) AS t
     WHERE v.user_id = $1 AND v.deleted_at IS NULL AND (v.status IS NULL OR v.status = 'ready')
     GROUP BY t ORDER BY count DESC, t ASC LIMIT 200`,
    [req.user.id]
  );
  return rows;
});

app.post('/api/folders', { preHandler: authenticate }, async (req: any, reply) => {
  const name = String(req.body?.name || '').trim();
  if (!name) return reply.code(400).send({ error: 'Введите название папки' });
  const description = String(req.body?.description || '').trim().slice(0, 2000);
  const tags = normalizeTags(req.body?.tags);
  const color = req.body?.color ? String(req.body.color).slice(0, 20) : null;
  const { rows } = await pool.query(
    `INSERT INTO vfs_nodes (user_id, parent_id, type, name, description, tags, color, status)
     VALUES ($1,$2,'folder',$3,$4,$5::text[],$6,'ready') RETURNING *`,
    [req.user.id, req.body?.parentId || null, name, description, tags, color]
  );
  writeLog('INFO', 'VFS', `Создана папка "${name}"`);
  return rows[0];
});

app.get('/api/folders/tree', { preHandler: authenticate }, async (req: any) => {
  const { rows } = await pool.query(
    `SELECT id, parent_id, name, color FROM vfs_nodes
     WHERE user_id = $1 AND type = 'folder' AND deleted_at IS NULL
     ORDER BY name ASC`,
    [req.user.id]
  );
  return rows;
});

app.get('/api/folders/:id/path', { preHandler: authenticate }, async (req: any) => {
  const { rows } = await pool.query(
    `WITH RECURSIVE anc AS (
       SELECT id, parent_id, name, 0 AS depth FROM vfs_nodes WHERE id = $1 AND user_id = $2
       UNION ALL
       SELECT v.id, v.parent_id, v.name, a.depth + 1
       FROM vfs_nodes v JOIN anc a ON v.id = a.parent_id
       WHERE v.user_id = $2
     )
     SELECT id, name FROM anc ORDER BY depth DESC`,
    [req.params.id, req.user.id]
  );
  return rows;
});

app.patch('/api/nodes/:id', { preHandler: authenticate }, async (req: any, reply) => {
  const body = req.body || {};
  const updates: string[] = [];
  const params: any[] = [];

  if (body.name !== undefined) {
    const cleanName = String(body.name).trim();
    if (!cleanName) return reply.code(400).send({ error: 'Название не может быть пустым' });
    params.push(cleanName.slice(0, 255));
    updates.push(`name = $${params.length}`);
  }
  if (body.description !== undefined) {
    params.push(String(body.description || '').slice(0, 4000));
    updates.push(`description = $${params.length}`);
  }
  if (body.tags !== undefined) {
    params.push(normalizeTags(body.tags));
    updates.push(`tags = $${params.length}::text[]`);
  }
  if (body.color !== undefined) {
    params.push(body.color ? String(body.color).slice(0, 20) : null);
    updates.push(`color = $${params.length}`);
  }
  if (body.duration_sec !== undefined && Number.isFinite(Number(body.duration_sec))) {
    params.push(Math.max(0, Math.round(Number(body.duration_sec))));
    updates.push(`duration_sec = $${params.length}`);
  }
  if (body.width !== undefined && Number.isFinite(Number(body.width))) {
    params.push(Math.max(0, Math.round(Number(body.width))));
    updates.push(`width = $${params.length}`);
  }
  if (body.height !== undefined && Number.isFinite(Number(body.height))) {
    params.push(Math.max(0, Math.round(Number(body.height))));
    updates.push(`height = $${params.length}`);
  }
  if (body.watch_position_sec !== undefined && Number.isFinite(Number(body.watch_position_sec))) {
    params.push(Math.max(0, Math.round(Number(body.watch_position_sec))));
    updates.push(`watch_position_sec = $${params.length}`);
  }

  if (!updates.length) return reply.code(400).send({ error: 'Нечего обновлять' });
  updates.push('updated_at = now()');
  params.push(req.params.id, req.user.id);

  const { rows } = await pool.query(
    `UPDATE vfs_nodes SET ${updates.join(', ')} WHERE id = $${params.length - 1} AND user_id = $${params.length} RETURNING *`,
    params
  );
  if (!rows[0]) return reply.code(404).send({ error: 'Объект не найден' });

  const onlyProgress = updates.length === 2 && updates[0].startsWith('watch_position_sec =');
  if (!onlyProgress) invalidateFileMeta(req.params.id);

  return {
    ...rows[0],
    size_bytes: Number(rows[0].size_bytes),
    tags: Array.isArray(rows[0].tags) ? rows[0].tags : [],
    watch_position_sec: Number(rows[0].watch_position_sec || 0),
  };
});

app.post('/api/nodes/bulk-tags', { preHandler: authenticate }, async (req: any, reply) => {
  const ids: string[] = Array.isArray(req.body?.ids) ? req.body.ids.filter(Boolean) : [];
  const addTags = normalizeTags(req.body?.add);
  const removeTags = normalizeTags(req.body?.remove);
  if (!ids.length) return reply.code(400).send({ error: 'Не выбраны файлы' });

  const { rows } = await pool.query(
    `SELECT id, tags FROM vfs_nodes WHERE id = ANY($1::uuid[]) AND user_id = $2`,
    [ids, req.user.id]
  );
  for (const r of rows) {
    const set = new Set<string>(Array.isArray(r.tags) ? r.tags : []);
    for (const t of addTags) set.add(t);
    for (const t of removeTags) set.delete(t);
    const next = Array.from(set).slice(0, 30);
    await pool.query('UPDATE vfs_nodes SET tags = $1::text[], updated_at = now() WHERE id = $2', [next, r.id]);
    invalidateFileMeta(r.id);
  }
  return { ok: true, updated: rows.length };
});

app.post('/api/nodes/move', { preHandler: authenticate }, async (req: any, reply) => {
  const ids: string[] = Array.from(new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).filter(Boolean)));
  const targetParentId: string | null = req.body?.targetParentId ? String(req.body.targetParentId) : null;
  if (!ids.length) return reply.code(400).send({ error: 'Не выбраны объекты для перемещения' });

  if (targetParentId) {
    const target = (await pool.query(
      `SELECT id, type FROM vfs_nodes WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`,
      [targetParentId, req.user.id]
    )).rows[0];
    if (!target || target.type !== 'folder') return reply.code(400).send({ error: 'Целевая папка не найдена' });
    if (ids.includes(targetParentId)) return reply.code(400).send({ error: 'Нельзя переместить папку саму в себя' });

    const { rows: descRows } = await pool.query(
      `WITH RECURSIVE tree AS (
         SELECT id FROM vfs_nodes WHERE id = ANY($1::uuid[]) AND user_id = $2 AND type = 'folder'
         UNION ALL
         SELECT v.id FROM vfs_nodes v JOIN tree t ON v.parent_id = t.id WHERE v.user_id = $2 AND v.type = 'folder'
       ) SELECT id FROM tree`,
      [ids, req.user.id]
    );
    if (descRows.some((r) => String(r.id) === targetParentId)) {
      return reply.code(400).send({ error: 'Нельзя переместить папку в её вложенную папку' });
    }
  }

  const { rowCount } = await pool.query(
    `UPDATE vfs_nodes SET parent_id = $1, updated_at = now()
     WHERE id = ANY($2::uuid[]) AND user_id = $3 AND deleted_at IS NULL`,
    [targetParentId, ids, req.user.id]
  );
  for (const id of ids) invalidateFileMeta(id);
  writeLog('INFO', 'VFS', `Перемещено объектов: ${rowCount || 0} → ${targetParentId ? targetParentId.slice(0, 8) : 'Корень'}`);
  return { ok: true, moved: rowCount || 0 };
});

// --- THUMBNAILS (зашифрованные AES-256-GCM + кэш Redis с проверкой прав userId) ---
app.put('/api/files/:id/thumbnail', { preHandler: authenticate }, async (req: any, reply) => {
  const fileId = req.params.id;
  // Обложка нужна и папкам (превью содержимого), поэтому проверяем только владельца,
  // а не type='file' — иначе PUT для папки отдавал 404 «Файл не найден».
  const file = (await pool.query(
    'SELECT id, user_id, type FROM vfs_nodes WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL',
    [fileId, req.user.id]
  )).rows[0];
  if (!file) return reply.code(404).send({ error: 'Объект не найден' });
  const isFolder = file.type === 'folder';

  let buf: Buffer | null = null;
  let mimeType = 'image/webp';
  let width: number | null = null;
  let height: number | null = null;
  let durationSec: number | null = null;

  if (req.isMultipart?.()) {
    const part = await req.file();
    if (!part) return reply.code(400).send({ error: 'Миниатюра не передана' });
    buf = await part.toBuffer();
    mimeType = String(part.mimetype || 'image/webp');
  } else {
    const body = req.body || {};
    const raw = String(body.dataBase64 || '').replace(/^data:[^;]+;base64,/, '');
    if (!raw) return reply.code(400).send({ error: 'dataBase64 обязателен' });
    buf = Buffer.from(raw, 'base64');
    if (body.mimeType) mimeType = String(body.mimeType);
    if (body.width !== undefined && Number.isFinite(Number(body.width))) width = Math.max(1, Math.round(Number(body.width)));
    if (body.height !== undefined && Number.isFinite(Number(body.height))) height = Math.max(1, Math.round(Number(body.height)));
    if (body.durationSec !== undefined && Number.isFinite(Number(body.durationSec))) durationSec = Math.max(0, Math.round(Number(body.durationSec)));
  }

  if (!buf || !buf.length || buf.length > MAX_THUMB_BYTES) {
    return reply.code(400).send({ error: `Миниатюра должна быть от 1 Б до ${Math.round(MAX_THUMB_BYTES / 1024)} КБ` });
  }

  const { encrypted, ivHex, authTagHex } = encryptBuffer(buf, MASTER_KEY);
  await pool.query(
    `INSERT INTO file_thumbnails (file_id, mime_type, data_enc, iv_hex, auth_tag_hex, width, height, duration_sec, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now())
     ON CONFLICT (file_id) DO UPDATE SET
       mime_type = EXCLUDED.mime_type,
       data_enc = EXCLUDED.data_enc,
       iv_hex = EXCLUDED.iv_hex,
       auth_tag_hex = EXCLUDED.auth_tag_hex,
       width = COALESCE(EXCLUDED.width, file_thumbnails.width),
       height = COALESCE(EXCLUDED.height, file_thumbnails.height),
       duration_sec = COALESCE(EXCLUDED.duration_sec, file_thumbnails.duration_sec),
       updated_at = now()`,
    [fileId, mimeType, encrypted, ivHex, authTagHex, width, height, durationSec]
  );

  await pool.query(
    `UPDATE vfs_nodes SET
       has_thumb = true,
       width = COALESCE($2, width),
       height = COALESCE($3, height),
       duration_sec = COALESCE($4, duration_sec),
       updated_at = now()
     WHERE id = $1`,
    [fileId, width, height, durationSec]
  );

  await redis.set(`thumb:${fileId}`, encrypted, 'EX', THUMB_REDIS_TTL_SEC).catch(() => {});
  await redis.set(`thumb:meta:${fileId}`, JSON.stringify({ userId: file.user_id, mimeType, ivHex, authTagHex }), 'EX', THUMB_REDIS_TTL_SEC).catch(() => {});
  invalidateFileMeta(fileId);
  return { ok: true, sizeBytes: buf.length, isFolder };
});

// --- GET THUMBNAIL (Redis-кэш → БД, расшифровка AES-256-GCM, проверка владельца) ---
// Маршрут был утерян при разделении server.ts (остались только PUT и DELETE): отдавать
// миниатюру было нечем, GET отдавал 404 и обложки не рендерились.
app.get('/api/files/:id/thumbnail', { preHandler: authenticate }, async (req: any, reply) => {
  const fileId = req.params.id;
  const cachedMetaRaw = await redis.get(`thumb:meta:${fileId}`).catch(() => null);
  if (cachedMetaRaw) {
    const meta = safeJsonParse<{ userId?: string; mimeType?: string; ivHex?: string; authTagHex?: string }>(cachedMetaRaw, {}, 'object');
    if (meta?.userId && String(meta.userId) !== String(req.user.id)) {
      return reply.code(404).send({ error: 'Миниатюра отсутствует' });
    }
    if (meta?.userId && meta.ivHex && meta.authTagHex) {
      const cachedEnc = await redis.getBuffer(`thumb:${fileId}`).catch(() => null);
      if (cachedEnc) {
        try {
          const plain = decryptBuffer(cachedEnc, MASTER_KEY, meta.ivHex, meta.authTagHex);
          reply.header('Content-Type', meta.mimeType || 'image/webp').header('Cache-Control', 'private, max-age=86400');
          return reply.send(plain);
        } catch {
          // Битый кэш — перечитываем из БД и перезаписываем кэш ниже
          await redis.del(`thumb:${fileId}`, `thumb:meta:${fileId}`).catch(() => {});
        }
      }
    }
  }

  const { rows } = await pool.query(
    `SELECT v.user_id, t.mime_type, t.data_enc, t.iv_hex, t.auth_tag_hex
     FROM file_thumbnails t JOIN vfs_nodes v ON v.id = t.file_id
     WHERE t.file_id = $1 AND v.user_id = $2`,
    [fileId, req.user.id]
  );
  if (!rows[0]) return reply.code(404).send({ error: 'Миниатюра отсутствует' });
  const r = rows[0];
  await redis.set(`thumb:${fileId}`, r.data_enc, 'EX', THUMB_REDIS_TTL_SEC).catch(() => {});
  await redis.set(`thumb:meta:${fileId}`, JSON.stringify({ userId: r.user_id, mimeType: r.mime_type, ivHex: r.iv_hex, authTagHex: r.auth_tag_hex }), 'EX', THUMB_REDIS_TTL_SEC).catch(() => {});
  let plain: Buffer;
  try {
    plain = decryptBuffer(r.data_enc, MASTER_KEY, r.iv_hex, r.auth_tag_hex);
  } catch (e: any) {
    writeLog('ERROR', 'VFS', `Не удалось расшифровать миниатюру ${fileId}: ${e?.message || e}`);
    return reply.code(500).send({ error: 'Миниатюра повреждена' });
  }
  reply.header('Content-Type', r.mime_type || 'image/webp').header('Cache-Control', 'private, max-age=86400');
  return reply.send(plain);
});

}

// --- SMART MULTI-MIRROR STREAMING ---
export type MirrorCandidate =
  | { kind: 'tg'; slug: 'tg'; nodeId: string; fileId: string; messageId: number; ready: boolean; readPriority: number; onlyFallback: boolean }
  | { kind: 'plugin'; slug: string; refId: string; pluginId: string; nodeId: string; meta: Record<string, any>; ready: boolean; readPriority: number; onlyFallback: boolean };

export function scoreCandidate(cand: MirrorCandidate, urgent: boolean): number {
  const inFlight = nodeInFlightDownloads.get(cand.nodeId) || 0;
  const speed = nodeSpeedMbps.get(cand.nodeId) ?? 4.0;
  const latencyMs = nodeLatencyMs.get(cand.nodeId) ?? 900;
  const errStreak = nodeErrorStreak.get(cand.nodeId) || 0;

  const readyPenalty = cand.ready ? 0 : 10000;
  const errPenalty = Math.min(30, errStreak * 6);
  const prioBonus = (cand.readPriority / 100) * 6;

  // Усиленный штраф inFlight * 25: параллельные чанки автоматически расходятся по разным нодам
  if (urgent) {
    const latPenalty = Math.min(12, latencyMs / 350);
    return readyPenalty + errPenalty + inFlight * 25 + latPenalty - prioBonus;
  }
  return readyPenalty + errPenalty + inFlight * 25 - Math.min(10, speed * 0.65) - prioBonus * 0.5;
}

async function fetchCandidateDecrypted(
  cand: MirrorCandidate,
  c: any,
  dek: Buffer,
  retriesOverride?: number,
  urgent = false
): Promise<Buffer> {
  const cfg = getConfig();
  nodeInFlightDownloads.set(cand.nodeId, (nodeInFlightDownloads.get(cand.nodeId) || 0) + 1);
  const attemptId = crypto.randomUUID();
  const fileId = String(c.file_id);
  const srcLabel = `${cand.slug.toUpperCase()}:${cand.nodeId.slice(0, 5)}`;
  activeMirrorAttempts.set(attemptId, {
    attemptId,
    fileId,
    chunkIndex: Number(c.chunk_index),
    slug: cand.slug,
    nodeId: cand.nodeId,
    startedAt: Date.now(),
    urgent,
  });
  const t0 = Date.now();
  try {
    if (cand.kind === 'tg') {
      const buf = await tgEngine.downloadAndDecryptChunk(
        cand.nodeId, cand.fileId, cand.messageId, dek, c.iv_hex, c.auth_tag_hex, c.chunk_index
      );
      const elapsed = Date.now() - t0;
      const mbps = Number(((buf.length / 1024 / 1024) / Math.max(0.02, elapsed / 1000)).toFixed(1));
      recordNodeDownloadMetrics(cand.nodeId, buf.length, elapsed);
      pushStreamEvent(fileId, { kind: 'ok', chunk: c.chunk_index, source: srcLabel, ms: elapsed, mbps, detail: `Скачан из ${srcLabel}` });
      l1Set(String(c.id), fileId, buf);
      if (cfg.cache_chunk_ttl_sec > 0) {
        const cipher = crypto.createCipheriv('aes-256-gcm', dek, Buffer.from(c.iv_hex, 'hex'));
        const encrypted = Buffer.concat([cipher.update(buf), cipher.final()]);
        await redis.set(`chunk:id:${c.id}`, encrypted, 'EX', cfg.cache_chunk_ttl_sec).catch(() => {});
      }
      return buf;
    }

    const { encrypted, ms } = await pluginEngine.downloadRawChunk(
      cand.pluginId, cand.nodeId, cand.meta, c.chunk_index, retriesOverride
    );
    const elapsed = ms || (Date.now() - t0);
    const mbps = Number(((encrypted.length / 1024 / 1024) / Math.max(0.02, elapsed / 1000)).toFixed(1));
    recordNodeDownloadMetrics(cand.nodeId, encrypted.length, elapsed);

    let plain: Buffer;
    try {
      plain = decryptBuffer(encrypted, dek, c.iv_hex, c.auth_tag_hex);
      if (cand.refId) redis.del(`badref:${cand.refId}`).catch(() => {});
    } catch (decErr: any) {
      if (cand.kind === 'plugin' && cand.refId) {
        redis.set(`badref:${cand.refId}`, '1', 'EX', 86400).catch(() => {});
        pool.query('DELETE FROM plugin_chunk_refs WHERE id = $1', [cand.refId])
          .then(async () => {
            const { rows } = await pool.query(
              `SELECT (c.tg_file_id IS NOT NULL AND c.tg_node_id IS NOT NULL) AS has_tg,
                      (SELECT COUNT(*) FROM plugin_chunk_refs r WHERE r.chunk_id = c.id)::int AS refs
               FROM file_chunks c WHERE c.id = $1`,
              [c.id]
            );
            if (rows[0] && !rows[0].has_tg && Number(rows[0].refs) === 0) {
              await pool.query('UPDATE file_chunks SET is_complete = false, last_error = $1 WHERE id = $2', [`AES-GCM corrupt (${cand.slug})`, c.id]);
            }
            invalidateFileMeta(fileId);
          })
          .catch(() => {});
      }
      const msg = `${srcLabel} AES-GCM got=${encrypted.length}B exp=${c.size_bytes}B`;
      pushStreamEvent(fileId, { kind: 'fail', chunk: c.chunk_index, source: srcLabel, ms: elapsed, detail: msg });
      writeLog('WARN', 'STREAM', `Ошибка AES-GCM [${cand.slug}:${cand.nodeId.slice(0, 6)}] чанка #${c.chunk_index}: битое зеркало удалено из БД`);
      throw decErr;
    }

    pushStreamEvent(fileId, { kind: 'ok', chunk: c.chunk_index, source: srcLabel, ms: elapsed, mbps, detail: `Скачан из ${srcLabel}` });
    l1Set(String(c.id), fileId, plain);
    if (cfg.cache_chunk_ttl_sec > 0) {
      await redis.set(`chunk:id:${c.id}`, encrypted, 'EX', cfg.cache_chunk_ttl_sec).catch(() => {});
    }
    return plain;
  } catch (e: any) {
    recordNodeError(cand.nodeId);
    pushStreamEvent(fileId, { kind: 'fail', chunk: c.chunk_index, source: srcLabel, ms: Date.now() - t0, detail: `${srcLabel}: ${String(e?.message || e).slice(0, 75)}` });
    throw e;
  } finally {
    activeMirrorAttempts.delete(attemptId);
    nodeInFlightDownloads.set(cand.nodeId, Math.max(0, (nodeInFlightDownloads.get(cand.nodeId) || 1) - 1));
  

  }
}

// --- SMART MULTI-MIRROR STREAMING: getOrFetchChunk (дедупликация in-flight + L1 + urgent-гонка) ---
async function fetchChunkSmart(c: any, dek: Buffer, urgent = false): Promise<Buffer> {
  const cfg = getConfig();
  const chunkId = String(c.id);
  const fileId = String(c.file_id);
  const unifiedKey = `chunk:id:${chunkId}`;

  // 0. L1 RAM LRU cache (< 1 мс, без Redis и без повторной расшифровки)
  const l1Buf = l1Get(chunkId);
  if (l1Buf) {
    pushStreamEvent(fileId, { kind: 'l1', chunk: c.chunk_index, source: 'L1-RAM', ms: 0, detail: 'Из RAM-кэша' });
    return l1Buf;
  }

  // 1. Единый кэш Redis по chunk_id (< 5 мс) с самоочисткой при ошибке AES-GCM
  if (cfg.cache_chunk_ttl_sec > 0) {
    const t0 = Date.now();
    const cachedEnc = await redis.getBuffer(unifiedKey);
    if (cachedEnc) {
      try {
        bumpRedisHits();
        const plain = decryptBuffer(cachedEnc, dek, c.iv_hex, c.auth_tag_hex);
        const ms = Date.now() - t0;
        l1Set(chunkId, fileId, plain);
        pushStreamEvent(fileId, { kind: 'redis', chunk: c.chunk_index, source: 'REDIS', ms, detail: 'Из Redis-кэша' });
        if (cfg.log_chunk_details) {
          writeLog('INFO', 'STREAM', `Чанк #${c.chunk_index} из единого Redis Cache за ${ms} мс`);
        }
        return plain;
      } catch {
        await redis.del(unifiedKey).catch(() => {});
        writeLog('WARN', 'STREAM', `Удалён повреждённый кэш Redis для чанка #${c.chunk_index}`);
      }
    }
  }

  // 2. Собираем ВСЕ зеркала этого чанка
  const candidates: MirrorCandidate[] = [];
  const badFallbackCandidates: MirrorCandidate[] = [];
  const tgStatus = tgEngine.getNodesStatus();
  const tgPol = getServiceBalancerPolicy('tg');

  if (c.tg_file_id && c.tg_node_id) {
    const st = tgStatus.find((x) => x.id === c.tg_node_id);
    if (!st || st.isActive) {
      candidates.push({
        kind: 'tg',
        slug: 'tg',
        nodeId: String(c.tg_node_id),
        fileId: String(c.tg_file_id),
        messageId: Number(c.tg_message_id),
        ready: st ? st.status === 'online' : true,
        readPriority: tgPol.read_priority,
        onlyFallback: tgPol.only_fallback,
      });
    }
  }

  const { rows: plRefs } = await pool.query(
    `SELECT r.id, r.plugin_id, r.node_id, r.meta_json, p.slug
     FROM plugin_chunk_refs r JOIN storage_plugins p ON p.id = r.plugin_id
     WHERE r.chunk_id=$1`,
    [c.id]
  );
  for (const r of plRefs) {
    const pId = String(r.plugin_id), nId = String(r.node_id), slug = String(r.slug);
    if (!pluginEngine.isNodeEnabled(pId, nId)) continue;
    const pol = getServiceBalancerPolicy(slug);
    const cand: MirrorCandidate = {
      kind: 'plugin',
      slug,
      refId: String(r.id),
      pluginId: pId,
      nodeId: nId,
      meta: r.meta_json || {},
      ready: pluginEngine.isNodeReady(pId, nId),
      readPriority: pol.read_priority,
      onlyFallback: pol.only_fallback,
    };
    const isBad = await redis.get(`badref:${r.id}`).catch(() => null);
    if (isBad) badFallbackCandidates.push(cand);
    else candidates.push(cand);
  }

  if (!candidates.length && badFallbackCandidates.length > 0) {
    candidates.push(...badFallbackCandidates);
  }

  if (!candidates.length) throw new Error(`Нет доступных активных нод для чанка #${c.chunk_index}`);

  // Проверяем legacy-ключи в Redis (с самоочисткой)
  if (cfg.cache_chunk_ttl_sec > 0) {
    for (const cand of candidates) {
      const legacyKey = cand.kind === 'tg' ? `chunk:tg:${cand.fileId}` : `chunk:pl:${cand.refId}`;
      const legBuf = await redis.getBuffer(legacyKey);
      if (legBuf) {
        try {
          bumpRedisHits();
          const plain = decryptBuffer(legBuf, dek, c.iv_hex, c.auth_tag_hex);
          await redis.set(unifiedKey, legBuf, 'EX', cfg.cache_chunk_ttl_sec).catch(() => {});
          l1Set(chunkId, fileId, plain);
          pushStreamEvent(fileId, { kind: 'redis', chunk: c.chunk_index, source: 'REDIS-OLD', ms: 0, detail: 'Из legacy Redis-кэша' });
          return plain;
        } catch {
          await redis.del(legacyKey).catch(() => {});
        }
      }
    }
  }

  // 3. Жёсткое правило NO-TG-PRIMARY + скоринг зеркал
  const primary = candidates.filter((x) => !x.onlyFallback).sort((a, b) => scoreCandidate(a, urgent) - scoreCandidate(b, urgent));
  const fallback = candidates.filter((x) => x.onlyFallback).sort((a, b) => scoreCandidate(a, urgent) - scoreCandidate(b, urgent));
  const ordered = [...primary, ...fallback];

  // 3.5 Hedged-гонка для срочного чанка видеоплеера / перемотки
  if (urgent && ordered.length >= 2) {
    const first = ordered[0];
    const second = ordered[1];
    const hedgeDelayMs = !second.onlyFallback ? 300 : 1200;
    let hedgeTimer: NodeJS.Timeout | null = null;
    try {
      const p1 = fetchCandidateDecrypted(first, c, dek, 1, true);
      p1.catch(() => {});

      const winner = await new Promise<Buffer>((resolve, reject) => {
        let settled = false;
        let p2: Promise<Buffer> | null = null;
        let failures = 0;

        const onDone = (buf: Buffer) => {
          if (settled) return;
          settled = true;
          if (hedgeTimer) clearTimeout(hedgeTimer);
          resolve(buf);
        };
        const onFail = (err: any) => {
          failures++;
          if (!p2 && !settled) {
            if (hedgeTimer) clearTimeout(hedgeTimer);
            pushStreamEvent(fileId, { kind: 'hedge', chunk: c.chunk_index, source: `${second.slug.toUpperCase()}:${second.nodeId.slice(0, 5)}`, detail: `Fallback после сбоя ${first.slug.toUpperCase()}` });
            p2 = fetchCandidateDecrypted(second, c, dek, 1, true);
            p2.then(onDone, (e2) => { if (!settled) { settled = true; reject(e2); } });
            return;
          }
          if (failures >= 2 && !settled) {
            settled = true;
            reject(err);
          }
        };

        p1.then(onDone, onFail);
        hedgeTimer = setTimeout(() => {
          if (settled) return;
          pushStreamEvent(fileId, { kind: 'hedge', chunk: c.chunk_index, source: `${second.slug.toUpperCase()}:${second.nodeId.slice(0, 5)}`, ms: hedgeDelayMs, detail: `Hedge-гонка против ${first.slug.toUpperCase()}` });
          p2 = fetchCandidateDecrypted(second, c, dek, 1, true);
          p2.then(onDone, onFail);
        }, hedgeDelayMs);
      });

      return winner;
    } catch {
      if (hedgeTimer) clearTimeout(hedgeTimer);
    }
  }

  // 4. Быстрый проход (1 попытка на зеркало при наличии запасных — мгновенный failover)
  const retryable: MirrorCandidate[] = [];
  let lastErr: any = null;
  const fastRetries = ordered.length > 1 ? 1 : undefined;
  for (const cand of ordered) {
    try {
      return await fetchCandidateDecrypted(cand, c, dek, fastRetries, urgent);
    } catch (e: any) {
      lastErr = e;
      if (!isPermanentHttpError(e?.message)) retryable.push(cand);
      if (ordered.length > 1) {
        writeLog('WARN', 'STREAM', `Fast-Failover чанка #${c.chunk_index} с [${cand.slug}:${cand.nodeId.slice(0, 6)}]: ${e.message}`);
      }
    }
  }

  // 5. Полный проход с повторами (ТОЛЬКО по не-401/403/404/410 зеркалам)
  if (retryable.length > 0 && ordered.length > 1) {
    for (const cand of retryable) {
      try {
        return await fetchCandidateDecrypted(cand, c, dek, undefined, urgent);
      } catch (e: any) {
        lastErr = e;
      }
    }
  }

  throw lastErr || new Error('Нет доступных активных нод для скачивания этого чанка');
}

function getOrFetchChunk(c: any, dek: Buffer, urgent = false): Promise<Buffer> {
  const key = String(c.id);
  const l1 = l1Get(key);
  if (l1) {
    pushStreamEvent(String(c.file_id), { kind: 'l1', chunk: c.chunk_index, source: 'L1-RAM', ms: 0, detail: 'Из RAM-кэша' });
    return Promise.resolve(l1);
  }
  const existing = inFlightFetches.get(key);
  if (existing) {
    // Если старый не-urgent prefetch уже висит > 350мс, запускаем параллельную срочную гонку
    if (urgent && !existing.urgent && Date.now() - existing.startedAt > 350) {
      const fastPromise = fetchChunkSmart(c, dek, true);
      return Promise.any([existing.promise, fastPromise]);
    }
    return existing.promise;
  }
  // Очистка в finally: удаляем запись только если в map лежит именно ЭТА промис-группа
  // (за время полёта мог появиться новый entry после urgent-гонки), плюс страховочный
  // таймаут на случай никогда не резолвящегося промиса — иначе утечка памяти.
  const p = fetchChunkSmart(c, dek, urgent).finally(() => {
    const cur = inFlightFetches.get(key);
    if (cur && cur.promise === p) inFlightFetches.delete(key);
  });
  inFlightFetches.set(key, { promise: p, urgent, startedAt: Date.now() });
  const MAX_INFLIGHT_MS = 10 * 60_000;
  setTimeout(() => {
    const cur = inFlightFetches.get(key);
    if (cur && cur.promise === p && Date.now() - cur.startedAt >= MAX_INFLIGHT_MS) {
      inFlightFetches.delete(key);
    }
  }, MAX_INFLIGHT_MS).unref?.();
  return p;
}

export { getOrFetchChunk };
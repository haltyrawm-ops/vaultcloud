// --- server_part3: продолжение server.ts (STREAMING, DOWNLOADS, SHARE, ANALYTICS, START) ---
import type { FastifyInstance } from 'fastify';
import crypto from 'crypto';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { Readable } from 'stream';
import { decryptString } from './core';
import { runAutoRebalanceOnce } from './server_part2';
import type { DownloadJob } from './server';
import {
  MASTER_KEY, pool, redis,
  DOWNLOAD_TEMP_DIR, L1_CACHE_MAX_BYTES,
  tgEngine, pluginEngine,
  writeLog,
  authenticate,
  invalidateFileMeta,
  getCachedFileMeta,
  fileMetaCache,
  l1Hits, l1UsedBytes, l1PlainCache,
  redisHits,
  pushStreamEvent,
  fileStreamEvents,
  activeMirrorAttempts,
  nodeInFlightDownloads, nodeSpeedMbps, nodeLatencyMs, nodeErrorStreak,
  getServiceBalancerPolicy,
  getDailyUploadBytes,
  serviceQuotaBlockedUntil,
  downloadJobs,
  replicationJobs,
  authAttempts,
  purgeVfsSubtreeFromCloud,
  deleteVfsSubtreeTransactional,
  getRuntimeConfig,
  ensureSchema,
  restoreQuotaBlocksFromRedis,
  restoreNodeStatsFromRedis,
  reloadSettings,
  reloadAllNodes,
} from './server';
import { getOrFetchChunk } from './server_part4';

export function registerServerPart3(app: FastifyInstance) {

function triggerPrefetchAhead(chunkRows: any[], fromIdx: number, dek: Buffer, isVideoStart = false) {
  const ahead = Math.max(1, Math.min(6, getRuntimeConfig().prefetch_chunks || 0));
  for (let j = fromIdx; j < Math.min(chunkRows.length, fromIdx + ahead); j++) {
    if (chunkRows[j]) getOrFetchChunk(chunkRows[j], dek, false).catch(() => {});
  }
  if (isVideoStart && chunkRows.length > 1) {
    const last = chunkRows[chunkRows.length - 1];
    if (last) getOrFetchChunk(last, dek, false).catch(() => {});
    if (chunkRows.length > 2) {
      const prevLast = chunkRows[chunkRows.length - 2];
      if (prevLast) getOrFetchChunk(prevLast, dek, false).catch(() => {});
    }
  }
}

app.post('/api/files/:id/warmup', { preHandler: authenticate }, async (req: any, reply) => {
  const meta = await getCachedFileMeta(req.params.id);
  if (!meta || meta.file.user_id !== req.user.id || meta.file.type !== 'file') {
    return reply.code(404).send({ error: 'Файл не найден' });
  }
  if (meta.chunkRows.length > 0) {
    getOrFetchChunk(meta.chunkRows[0], meta.dek, true)
      .then(() => triggerPrefetchAhead(meta.chunkRows, 1, meta.dek, meta.isVideo))
      .catch(() => {});
    if (meta.isVideo && meta.chunkRows.length > 1) {
      getOrFetchChunk(meta.chunkRows[meta.chunkRows.length - 1], meta.dek, false).catch(() => {});
    }
  }
  return {
    ok: true,
    totalChunks: meta.chunkRows.length,
    chunkSizeBytes: meta.chunkSize,
    hasThumb: Boolean(meta.file.has_thumb),
  };
});

app.post('/api/files/:id/prefetch', { preHandler: authenticate }, async (req: any, reply) => {
  const meta = await getCachedFileMeta(req.params.id);
  if (!meta || meta.file.user_id !== req.user.id || meta.file.type !== 'file') {
    return reply.code(404).send({ error: 'Файл не найден' });
  }
  const fromChunk = Number((req.body as any)?.fromChunk || 0);
  triggerPrefetchAhead(meta.chunkRows, fromChunk, meta.dek, fromChunk === 0 && meta.isVideo);
  return { ok: true };
});

app.get('/api/files/:id/stream-debug', { preHandler: authenticate }, async (req: any, reply) => {
  const fileId = req.params.id;
  const meta = await getCachedFileMeta(fileId);
  if (!meta || meta.file.user_id !== req.user.id) return reply.code(404).send({ error: 'Файл не найден' });
  const now = Date.now();
  const active = Array.from(activeMirrorAttempts.values())
    .filter((a) => a.fileId === fileId)
    .map((a) => ({
      chunkIndex: a.chunkIndex,
      source: `${a.slug.toUpperCase()}:${a.nodeId.slice(0, 5)}`,
      elapsedMs: now - a.startedAt,
      urgent: a.urgent,
    }))
    .sort((a, b) => b.elapsedMs - a.elapsedMs);

  return {
    totalChunks: meta.chunkRows.length,
    chunkSizeBytes: meta.chunkSize,
    totalSizeBytes: meta.totalSize,
    l1Cache: {
      usedMb: Number((l1UsedBytes / 1024 / 1024).toFixed(1)),
      maxMb: Math.round(L1_CACHE_MAX_BYTES / 1024 / 1024),
      chunksCount: l1PlainCache.size,
      hits: l1Hits,
    },
    active,
    events: fileStreamEvents.get(fileId) || [],
  };
});

async function assembleFileInBackground(job: DownloadJob, fileChunkSize: number, chunkRows: any[], dek: Buffer) {
  const t0 = Date.now();
  let fh: fsp.FileHandle | null = null;
  try {
    if (job.totalSize === 0) {
      await fsp.writeFile(job.filePath, Buffer.alloc(0));
      job.status = 'ready'; job.expiresAt = Date.now() + Math.max(1, getRuntimeConfig().assembled_ttl_min || 10) * 60_000;
      return;
    }
    fh = await fsp.open(job.filePath, 'w');
    const conc = Math.max(1, Math.min(8, getRuntimeConfig().download_concurrency || 4));
    let cursor = 0;
    const worker = async () => {
      while (cursor < chunkRows.length) {
        const i = cursor++;
        const plain = await getOrFetchChunk(chunkRows[i], dek, false);
        await fh!.write(plain, 0, plain.length, i * fileChunkSize);
        job.doneChunks++;
      }
    };
    await Promise.all(Array.from({ length: Math.min(conc, chunkRows.length || 1) }, () => worker()));
    await fh.truncate(job.totalSize);
    await fh.close(); fh = null;
    job.status = 'ready'; job.expiresAt = Date.now() + Math.max(1, getRuntimeConfig().assembled_ttl_min || 10) * 60_000;

    const sec = Math.max(0.1, (Date.now() - t0) / 1000);
    const mb = (job.totalSize / 1024 / 1024).toFixed(2);
    const mbps = ((job.totalSize / 1024 / 1024) / sec).toFixed(1);
    writeLog('INFO', 'STREAM', `Сборка "${job.fileName}" готова (${mb} МБ за ${sec.toFixed(1)}с, ${mbps} МБ/с)`);
  } catch (err: any) {
    if (fh) await fh.close().catch(() => {});
    await fsp.unlink(job.filePath).catch(() => {});
    job.status = 'error'; job.error = err.message; job.expiresAt = Date.now() + 60_000;
    writeLog('ERROR', 'STREAM', `Ошибка сборки "${job.fileName}": ${err.message}`);
  }
}

app.post('/api/files/:id/prepare-download', { preHandler: authenticate }, async (req: any, reply) => {
  const file = (await pool.query('SELECT * FROM vfs_nodes WHERE id=$1 AND user_id=$2', [req.params.id, req.user.id])).rows[0];
  if (!file || file.type !== 'file') return reply.code(404).send({ error: 'Файл не найден' });
  for (const job of downloadJobs.values()) {
    if (job.fileId === file.id && job.userId === req.user.id && job.status !== 'error') {
      if (job.status === 'ready' && !(await fsp.stat(job.filePath).then(() => true).catch(() => false))) continue;
      return { jobId: job.id };
    }
  }
  const chunkRows = (await pool.query('SELECT * FROM file_chunks WHERE file_id=$1 ORDER BY chunk_index ASC', [file.id])).rows;
  const jobId = crypto.randomUUID();
  const job: DownloadJob = {
    id: jobId, fileId: file.id, userId: req.user.id, fileName: file.name, mimeType: file.mime_type || 'application/octet-stream',
    totalSize: Number(file.size_bytes), totalChunks: chunkRows.length || 1, doneChunks: 0, status: 'assembling',
    filePath: path.join(DOWNLOAD_TEMP_DIR, `${jobId}.bin`), expiresAt: Date.now() + 3600_000,
  };
  downloadJobs.set(jobId, job);
  writeLog('INFO', 'STREAM', `Запущена сборка "${file.name}" (${chunkRows.length} ч., потоков: ${getRuntimeConfig().download_concurrency})`);
  assembleFileInBackground(job, Number(file.chunk_size_bytes) || 16 * 1024 * 1024, chunkRows, Buffer.from(decryptString(file.encrypted_dek, MASTER_KEY), 'hex'));
  return { jobId };
});

app.get('/api/downloads/:jobId/status', { preHandler: authenticate }, async (req: any, reply) => {
  const job = downloadJobs.get(req.params.jobId);
  if (!job || job.userId !== req.user.id) return reply.code(404).send({ error: 'Задача не найдена' });
  return { status: job.status, doneChunks: job.doneChunks, totalChunks: job.totalChunks, pct: job.status === 'ready' ? 100 : Math.round((job.doneChunks / (job.totalChunks || 1)) * 100), fileName: job.fileName, error: job.error };
});

app.get('/api/downloads/:jobId/file', { preHandler: authenticate }, async (req: any, reply) => {
  const job = downloadJobs.get(req.params.jobId);
  if (!job || job.userId !== req.user.id || job.status !== 'ready') return reply.code(404).send({ error: 'Файл не готов' });
  const stat = await fsp.stat(job.filePath).catch(() => null);
  if (!stat) return reply.code(404).send({ error: 'Файл удалён' });
  if (!job.counted) { job.counted = true; pool.query("INSERT INTO analytics_events (user_id, event_type, bytes) VALUES ($1,'download',$2)", [job.userId, job.totalSize]).catch(() => {}); }
  let start = 0, end = stat.size - 1;
  if (req.headers.range && stat.size > 0) {
    const parts = req.headers.range.replace(/bytes=/, '').split('-');
    start = parseInt(parts[0], 10); end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;
    reply.code(206).header('Content-Range', `bytes ${start}-${end}/${stat.size}`);
  } else reply.code(200);
  reply.header('Accept-Ranges', 'bytes').header('Content-Length', stat.size === 0 ? 0 : end - start + 1).header('Content-Type', job.mimeType).header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(job.fileName)}`);
  return stat.size === 0 ? reply.send(Buffer.alloc(0)) : reply.send(fs.createReadStream(job.filePath, { start, end }));
});

async function streamFileResponse(fileId: string, req: any, reply: any, downloadFlag: boolean, rejectDeleted = false) {
  const meta = await getCachedFileMeta(fileId);
  if (!meta || (rejectDeleted && meta.file.deleted_at)) return reply.code(404).send({ error: 'Файл не найден' });
  const { file, dek, chunkRows, chunkSize, totalSize, isVideo } = meta;
  if (totalSize === 0) return reply.header('Content-Type', file.mime_type || 'application/octet-stream').code(200).send(Buffer.alloc(0));

  let start = 0, end = totalSize - 1, statusCode = 200;
  let openEndedRange = false;
  if (req.headers.range) {
    const parts = String(req.headers.range).replace(/bytes=/, '').split('-');
    start = parseInt(parts[0], 10);
    openEndedRange = !parts[1];
    end = parts[1] ? parseInt(parts[1], 10) : totalSize - 1;
    if (isNaN(start) || isNaN(end) || start >= totalSize || end >= totalSize || start > end) {
      return reply.code(416).header('Content-Range', `bytes */${totalSize}`).send();
    }
    statusCode = 206;
  }

  if (isVideo && !downloadFlag && statusCode === 206 && openEndedRange) {
    const chunkIdxForStart = Math.floor(start / chunkSize);
    const chunkEnd = Math.min(totalSize - 1, (chunkIdxForStart + 1) * chunkSize - 1);
    const minSliceEnd = Math.min(totalSize - 1, start + 4 * 1024 * 1024 - 1);
    end = Math.min(totalSize - 1, Math.max(chunkEnd, minSliceEnd));
  }

  const sIdx = Math.floor(start / chunkSize), eIdx = Math.floor(end / chunkSize);
  pushStreamEvent(fileId, { kind: 'range', chunk: sIdx, detail: `Range ${start}-${end} (ч. #${sIdx}${eIdx !== sIdx ? `..#${eIdx}` : ''})` });

  let aborted = false;
  const onClose = () => {
    if (!reply.raw.writableEnded) {
      aborted = true;
      pushStreamEvent(fileId, { kind: 'abort', chunk: sIdx, detail: `Клиент закрыл поток #${sIdx}` });
    }
  };
  reply.raw.on('close', onClose);

  let first: Buffer;
  try {
    if (!chunkRows[sIdx]) throw new Error(`Чанк #${sIdx} отсутствует`);
    // Сначала скачиваем СРОЧНЫЙ чанк на 100% скорости ноды, и только после него — prefetch следующих
    first = await getOrFetchChunk(chunkRows[sIdx], dek, true);
    if (!aborted && !reply.raw.destroyed) {
      triggerPrefetchAhead(chunkRows, sIdx + 1, dek, sIdx === 0 && isVideo);
    }
  } catch (err: any) {
    reply.raw.removeListener('close', onClose);
    if (aborted || reply.raw.destroyed) return reply.code(499).send();
    pushStreamEvent(fileId, { kind: 'fail', chunk: sIdx, detail: `HTTP 500: ${String(err?.message || err).slice(0, 90)}` });
    return reply.code(500).send({ error: err.message });
  }

  if (aborted || reply.raw.destroyed) {
    reply.raw.removeListener('close', onClose);
    return reply.code(499).send();
  }

  if (statusCode === 206) reply.code(206).header('Content-Range', `bytes ${start}-${end}/${totalSize}`);
  else {
    reply.code(200);
    writeLog('INFO', 'STREAM', `Скачивание "${file.name}" (${(totalSize / 1024 / 1024).toFixed(2)} МБ)`);
    pool.query("INSERT INTO analytics_events (user_id, event_type, bytes) VALUES ($1,'download',$2)", [file.user_id, totalSize]).catch(() => {});
  }

  reply
    .header('Accept-Ranges', 'bytes')
    .header('Content-Length', end - start + 1)
    .header('Content-Type', file.mime_type || 'application/octet-stream')
    .header('X-Accel-Buffering', 'no');
  if (isVideo && !downloadFlag) reply.header('Cache-Control', 'private, max-age=3600');
  if (downloadFlag) reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`);

  return reply.send(Readable.from((async function* () {
    try {
      for (let i = sIdx; i <= eIdx; i++) {
        if (aborted || reply.raw.destroyed) break;
        if (i + 1 < chunkRows.length) triggerPrefetchAhead(chunkRows, i + 1, dek, false);
        const plain = i === sIdx ? first : await getOrFetchChunk(chunkRows[i], dek, isVideo);
        if (!plain.length) break;
        const gs = i * chunkSize;
        const sliceStart = Math.max(0, start - gs);
        const sliceEnd = Math.min(plain.length, end - gs + 1);
        if (sliceEnd > sliceStart) yield plain.subarray(sliceStart, sliceEnd);
      }
    } finally {
      reply.raw.removeListener('close', onClose);
    }
  })()));
}

app.get('/api/files/:id/stream', { preHandler: authenticate }, (req: any, reply) => streamFileResponse(req.params.id, req, reply, req.query.download === '1'));

app.delete('/api/files/:id', { preHandler: authenticate }, async (req: any, reply) => {
  if (req.query.hard === 'true') {
    const file = (await pool.query('SELECT name FROM vfs_nodes WHERE id=$1 AND user_id=$2', [req.params.id, req.user.id])).rows[0];
    if (!file) return reply.code(404).send({ error: 'Файл не найден' });
    // Атомарно: purge из облаков + каскадный DELETE vfs_nodes в одной транзакции
    await deleteVfsSubtreeTransactional([req.params.id]);
    writeLog('WARN', 'VFS', `Удалено окончательно: "${file.name}"`);
  } else {
    const { rows } = await pool.query('UPDATE vfs_nodes SET deleted_at=now() WHERE id=$1 AND user_id=$2 RETURNING name', [req.params.id, req.user.id]);
    invalidateFileMeta(req.params.id);
    writeLog('INFO', 'VFS', `Перемещено в корзину: "${rows[0]?.name}"`);
  }
  return { ok: true };
});

app.delete('/api/trash', { preHandler: authenticate }, async (req: any) => {
  const ids = (await pool.query('SELECT id FROM vfs_nodes WHERE user_id=$1 AND deleted_at IS NOT NULL', [req.user.id])).rows.map((r) => r.id);
  if (ids.length) {
    // Атомарно: purge каждого подерева из облаков + каскадный DELETE в одной транзакции
    await deleteVfsSubtreeTransactional(ids);
    writeLog('WARN', 'VFS', `Корзина очищена (${ids.length} объектов удалено из облаков)`);
  }
  return { ok: true, deleted: ids.length };
});

app.post('/api/files/:id/restore', { preHandler: authenticate }, async (req: any) => {
  await pool.query('UPDATE vfs_nodes SET deleted_at=NULL WHERE id=$1 AND user_id=$2', [req.params.id, req.user.id]);
  invalidateFileMeta(req.params.id);
  return { ok: true };
});

app.post('/api/files/:id/share', { preHandler: authenticate }, async (req: any, reply) => {
  // Владельческая проверка: публичную ссылку может создать только владелец файла
  const file = (await pool.query(
    `SELECT id, user_id, type FROM vfs_nodes WHERE id=$1 AND user_id=$2 AND type='file' AND deleted_at IS NULL`,
    [req.params.id, req.user.id]
  )).rows[0];
  if (!file) return reply.code(404).send({ error: 'Файл не найден' });

  const { password, hours, maxDownloads } = req.body || {};
  const token = crypto.randomBytes(16).toString('hex');
  await pool.query('INSERT INTO share_links (file_id, token, password_hash, expires_at, max_downloads) VALUES ($1,$2,$3,$4,$5)', [
    file.id, token, password ? crypto.scryptSync(password, 'share_salt', 32).toString('hex') : null,
    hours ? new Date(Date.now() + Number(hours) * 3600 * 1000) : null, maxDownloads ? Number(maxDownloads) : null,
  ]);
  return { shareUrl: `/api/share/${token}`, token };
});

app.get('/api/share/:token', async (req: any, reply) => {
  const link = (await pool.query('SELECT * FROM share_links WHERE token=$1', [req.params.token])).rows[0];
  if (!link) return reply.code(404).send({ error: 'Ссылка не найдена' });
  if (link.expires_at && new Date(link.expires_at) < new Date()) return reply.code(410).send({ error: 'Срок ссылки истек' });
  if (link.max_downloads && link.downloads_count >= link.max_downloads) return reply.code(410).send({ error: 'Лимит исчерпан' });
  if (link.password_hash && crypto.scryptSync(req.query.password || '', 'share_salt', 32).toString('hex') !== link.password_hash) return reply.code(403).send({ error: 'Требуется пароль' });
  await pool.query('UPDATE share_links SET downloads_count = downloads_count + 1 WHERE id=$1', [link.id]);
  return streamFileResponse(link.file_id, req, reply, true, true);
});

// --- EXTENDED ANALYTICS ---
app.get('/api/analytics', { preHandler: authenticate }, async (req: any) => {
  const uid = req.user.id;

  const [vfsRes, trashRes, chunksRes, trafficRes, dailyRes, servicesRes, tgNodesRes, plNodesRes, topFilesRes, logsRes, memInfo] = await Promise.all([
    pool.query(
      `SELECT
         COALESCE(SUM(size_bytes) FILTER (WHERE type='file'),0)::bigint AS total_bytes,
         COUNT(*) FILTER (WHERE type='file')::int AS total_files,
         COUNT(*) FILTER (WHERE type='folder')::int AS total_folders,
         COALESCE(SUM(size_bytes) FILTER (WHERE type='file' AND mime_type LIKE 'video/%'),0)::bigint AS video_bytes,
         COUNT(*) FILTER (WHERE type='file' AND mime_type LIKE 'video/%')::int AS video_count,
         COALESCE(SUM(size_bytes) FILTER (WHERE type='file' AND mime_type LIKE 'audio/%'),0)::bigint AS audio_bytes,
         COUNT(*) FILTER (WHERE type='file' AND mime_type LIKE 'audio/%')::int AS audio_count,
         COALESCE(SUM(size_bytes) FILTER (WHERE type='file' AND mime_type LIKE 'image/%'),0)::bigint AS image_bytes,
         COUNT(*) FILTER (WHERE type='file' AND mime_type LIKE 'image/%')::int AS image_count,
         COALESCE(SUM(size_bytes) FILTER (WHERE type='file' AND (mime_type LIKE '%zip%' OR mime_type LIKE '%rar%' OR mime_type LIKE '%tar%' OR mime_type LIKE '%7z%' OR name ~* '\\.(zip|rar|7z|tar|gz)$')),0)::bigint AS archive_bytes,
         COUNT(*) FILTER (WHERE type='file' AND (mime_type LIKE '%zip%' OR mime_type LIKE '%rar%' OR mime_type LIKE '%tar%' OR mime_type LIKE '%7z%' OR name ~* '\\.(zip|rar|7z|tar|gz)$'))::int AS archive_count,
         COALESCE(SUM(size_bytes) FILTER (WHERE type='file' AND (mime_type LIKE 'application/pdf' OR mime_type LIKE 'text/%' OR name ~* '\\.(pdf|docx?|xlsx?|txt|md)$')),0)::bigint AS doc_bytes,
         COUNT(*) FILTER (WHERE type='file' AND (mime_type LIKE 'application/pdf' OR mime_type LIKE 'text/%' OR name ~* '\\.(pdf|docx?|xlsx?|txt|md)$'))::int AS doc_count
       FROM vfs_nodes WHERE user_id=$1 AND deleted_at IS NULL AND (status IS NULL OR status='ready')`,
      [uid]
    ),
    pool.query(
      `SELECT COALESCE(SUM(size_bytes),0)::bigint AS trash_bytes, COUNT(*)::int AS trash_files
       FROM vfs_nodes WHERE user_id=$1 AND deleted_at IS NOT NULL AND type='file'`,
      [uid]
    ),
    pool.query(
      `SELECT COUNT(c.id)::int AS total_chunks, COUNT(c.tg_file_id)::int AS tg_chunks, COALESCE(SUM(c.size_bytes) FILTER (WHERE c.tg_file_id IS NOT NULL),0)::bigint AS tg_bytes
       FROM file_chunks c JOIN vfs_nodes v ON v.id = c.file_id WHERE v.user_id=$1 AND v.deleted_at IS NULL AND (v.status IS NULL OR v.status='ready')`,
      [uid]
    ),
    pool.query(
      `SELECT
         COALESCE(SUM(bytes) FILTER (WHERE event_type='upload'),0)::bigint AS upload_bytes,
         COALESCE(SUM(bytes) FILTER (WHERE event_type='download'),0)::bigint AS download_bytes,
         COALESCE(SUM(bytes) FILTER (WHERE event_type='upload' AND created_at > now() - interval '24 hours'),0)::bigint AS upload_24h,
         COALESCE(SUM(bytes) FILTER (WHERE event_type='download' AND created_at > now() - interval '24 hours'),0)::bigint AS download_24h
       FROM analytics_events WHERE user_id=$1`,
      [uid]
    ),
    pool.query(
      `SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day,
         COALESCE(SUM(bytes) FILTER (WHERE event_type='upload'),0)::bigint AS upload_bytes,
         COALESCE(SUM(bytes) FILTER (WHERE event_type='download'),0)::bigint AS download_bytes
       FROM analytics_events
       WHERE user_id=$1 AND created_at >= date_trunc('day', now()) - interval '6 days'
       GROUP BY 1 ORDER BY 1 ASC`,
      [uid]
    ),
    pool.query(
      `SELECT p.id, p.slug, p.name, p.badge, p.color, p.is_enabled,
         COUNT(DISTINCT n.id)::int AS nodes_count,
         COUNT(DISTINCT n.id) FILTER (WHERE n.is_active)::int AS active_nodes_count,
         COUNT(r.id)::int AS chunks_count,
         COALESCE(SUM(r.size_bytes),0)::bigint AS total_bytes
       FROM storage_plugins p
       LEFT JOIN plugin_storage_nodes n ON n.plugin_id = p.id
       LEFT JOIN plugin_chunk_refs r ON r.node_id = n.id
       GROUP BY p.id ORDER BY total_bytes DESC, p.created_at ASC`
    ),
    pool.query(`SELECT id, name, is_active, total_bytes FROM tg_storage_nodes ORDER BY total_bytes DESC`),
    pool.query(
      `SELECT n.id, n.name, n.is_active, n.total_bytes, p.slug, p.badge, p.color
       FROM plugin_storage_nodes n JOIN storage_plugins p ON p.id = n.plugin_id ORDER BY n.total_bytes DESC`
    ),
    pool.query(
      `SELECT v.id, v.name, v.mime_type, v.size_bytes, v.total_chunks, v.created_at,
         (CASE WHEN EXISTS(SELECT 1 FROM file_chunks c WHERE c.file_id=v.id AND c.tg_file_id IS NOT NULL) THEN 1 ELSE 0 END +
          (SELECT COUNT(DISTINCT plugin_id)::int FROM plugin_chunk_refs r WHERE r.file_id=v.id))::int AS mirrors_count
       FROM vfs_nodes v
       WHERE v.user_id=$1 AND v.type='file' AND v.deleted_at IS NULL AND (v.status IS NULL OR v.status='ready')
       ORDER BY v.size_bytes DESC LIMIT 5`,
      [uid]
    ),
    pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE level='ERROR' AND created_at > now() - interval '24 hours')::int AS errors_24h,
         COUNT(*) FILTER (WHERE level='WARN' AND created_at > now() - interval '24 hours')::int AS warns_24h,
         COUNT(*) FILTER (WHERE category='STREAM' AND message LIKE '%Redis Cache%' AND created_at > now() - interval '24 hours')::int AS cache_hits_24h
       FROM system_logs`
    ),
    redis.info('memory').catch(() => ''),
  ]);

  const v = vfsRes.rows[0];
  const tr = trashRes.rows[0];
  const ch = chunksRes.rows[0];
  const tf = trafficRes.rows[0];
  const lg = logsRes.rows[0];

  const totalBytes = Number(v.total_bytes);
  const totalFiles = v.total_files;
  const knownBytes = Number(v.video_bytes) + Number(v.audio_bytes) + Number(v.image_bytes) + Number(v.archive_bytes) + Number(v.doc_bytes);
  const knownCount = v.video_count + v.audio_count + v.image_count + v.archive_count + v.doc_count;

  const tgLive = tgEngine.getNodesStatus();
  const plLive = pluginEngine.getNodesStatus();

  const serviceList = await Promise.all([
    (async () => {
      const pol = getServiceBalancerPolicy('tg');
      return {
        slug: 'tg', name: 'Telegram', badge: 'TG', color: '#0ea5e9',
        role: pol.role, onlyFallback: pol.only_fallback,
        quotaBlockedUntil: serviceQuotaBlockedUntil.get('tg') || null,
        dailyUploadedMb: Number(((await getDailyUploadBytes('tg')) / 1024 / 1024).toFixed(1)),
        nodesCount: tgNodesRes.rows.length,
        activeNodesCount: tgNodesRes.rows.filter((n) => n.is_active).length,
        chunksCount: ch.tg_chunks,
        bytes: Number(ch.tg_bytes),
      };
    })(),
    ...servicesRes.rows.map(async (s) => {
      const pol = getServiceBalancerPolicy(s.slug);
      return {
        slug: s.slug, name: s.name, badge: s.badge, color: s.color || '#8b5cf6',
        role: pol.role, onlyFallback: pol.only_fallback,
        quotaBlockedUntil: serviceQuotaBlockedUntil.get(s.slug) || null,
        dailyUploadedMb: Number(((await getDailyUploadBytes(s.slug)) / 1024 / 1024).toFixed(1)),
        nodesCount: s.nodes_count, activeNodesCount: s.active_nodes_count,
        chunksCount: s.chunks_count, bytes: Number(s.total_bytes),
      };
    }),
  ]);

  const physicalCloudBytes = serviceList.reduce((acc, s) => acc + s.bytes, 0);
  const redisMatch = String(memInfo || '').match(/used_memory_human:([^\r\n]+)/);

  const nodeStats = [
    ...tgNodesRes.rows.map((n) => ({
      id: n.id, name: n.name, badge: 'TG', color: '#0ea5e9',
      role: getServiceBalancerPolicy('tg').role,
      status: !n.is_active ? 'disabled' : tgLive.find((x) => x.id === n.id)?.status || 'online',
      totalBytes: Number(n.total_bytes),
      speedMbps: Number((nodeSpeedMbps.get(n.id) ?? 0).toFixed(1)),
      latencyMs: Math.round(nodeLatencyMs.get(n.id) ?? 0),
      errorStreak: nodeErrorStreak.get(n.id) || 0,
      inFlight: nodeInFlightDownloads.get(n.id) || 0,
    })),
    ...plNodesRes.rows.map((n) => ({
      id: n.id, name: n.name, badge: n.badge, color: n.color || '#8b5cf6',
      role: getServiceBalancerPolicy(n.slug).role,
      status: !n.is_active ? 'disabled' : plLive.find((x) => x.id === n.id)?.status || 'online',
      totalBytes: Number(n.total_bytes),
      speedMbps: Number((nodeSpeedMbps.get(n.id) ?? 0).toFixed(1)),
      latencyMs: Math.round(nodeLatencyMs.get(n.id) ?? 0),
      errorStreak: nodeErrorStreak.get(n.id) || 0,
      inFlight: nodeInFlightDownloads.get(n.id) || 0,
    })),
  ];

  return {
    totalBytes,
    physicalCloudBytes,
    redundancyFactor: totalBytes > 0 ? Number((physicalCloudBytes / totalBytes).toFixed(2)) : 0,
    totalFiles,
    totalFolders: v.total_folders,
    totalChunks: ch.total_chunks,
    avgFileSize: totalFiles > 0 ? Math.round(totalBytes / totalFiles) : 0,
    trashBytes: Number(tr.trash_bytes),
    trashFiles: tr.trash_files,
    categories: {
      video: { bytes: Number(v.video_bytes), count: v.video_count },
      audio: { bytes: Number(v.audio_bytes), count: v.audio_count },
      image: { bytes: Number(v.image_bytes), count: v.image_count },
      archive: { bytes: Number(v.archive_bytes), count: v.archive_count },
      doc: { bytes: Number(v.doc_bytes), count: v.doc_count },
      other: { bytes: Math.max(0, totalBytes - knownBytes), count: Math.max(0, totalFiles - knownCount) },
    },
    traffic: {
      uploadBytes: Number(tf.upload_bytes),
      downloadBytes: Number(tf.download_bytes),
      upload24h: Number(tf.upload_24h),
      download24h: Number(tf.download_24h),
    },
    daily: dailyRes.rows.map((r) => ({
      day: r.day,
      uploadBytes: Number(r.upload_bytes),
      downloadBytes: Number(r.download_bytes),
    })),
    services: serviceList,
    nodes: nodeStats,
    topFiles: topFilesRes.rows.map((f) => ({
      id: f.id, name: f.name, mimeType: f.mime_type, sizeBytes: Number(f.size_bytes),
      chunksCount: f.total_chunks, mirrorsCount: f.mirrors_count, createdAt: f.created_at,
    })),
    system: {
      errors24h: lg.errors_24h,
      warns24h: lg.warns_24h,
      cacheHits24h: lg.cache_hits_24h + redisHits,
      l1Cache: {
        usedMb: Number((l1UsedBytes / 1024 / 1024).toFixed(1)),
        maxMb: Math.round(L1_CACHE_MAX_BYTES / 1024 / 1024),
        chunksCount: l1PlainCache.size,
        hits: l1Hits,
      },
      redisMemory: redisMatch ? redisMatch[1].trim() : '—',
      activeReplications: Array.from(replicationJobs.values()).filter((j) => j.status === 'running').length,
      activeDownloads: Array.from(downloadJobs.values()).filter((j) => j.status === 'assembling').length,
    },
  };
});

async function startServer() {
  await fsp.rm(DOWNLOAD_TEMP_DIR, { recursive: true, force: true }).catch(() => {});
  await fsp.mkdir(DOWNLOAD_TEMP_DIR, { recursive: true });

  // Флаги isRunning: если итерация зависла (сеть/диск), следующий тик интервала
  // не накладывается на неё — иначе параллельные проходы и дубли unlink/delete.
  let isCleanupRunning = false;
  setInterval(async () => {
    if (isCleanupRunning) return;
    isCleanupRunning = true;
    try {
    const now = Date.now();
    for (const [id, job] of downloadJobs.entries()) {
      if (job.status !== 'assembling' && job.expiresAt < now) { downloadJobs.delete(id); await fsp.unlink(job.filePath).catch(() => {}); }
    }
    for (const [id, job] of replicationJobs.entries()) {
      if (job.status !== 'running' && job.expiresAt < now) replicationJobs.delete(id);
    }
    for (const [id, meta] of fileMetaCache.entries()) {
      if (meta.expiresAt < now) fileMetaCache.delete(id);
    }
    for (const [fid, evs] of fileStreamEvents.entries()) {
      if (!evs.length || evs[0].ts < now - 30 * 60_000) fileStreamEvents.delete(fid);
    }
    for (const [ip, st] of authAttempts.entries()) {
      if (st.resetAt <= now) authAttempts.delete(ip);
    }
    } finally {
      isCleanupRunning = false;
    }
  }, 60_000);

  setInterval(() => {
    runAutoRebalanceOnce().catch(() => {});
  }, 8 * 60_000);

  await ensureSchema();
  await restoreQuotaBlocksFromRedis();
  await restoreNodeStatsFromRedis();
  await reloadSettings();
  await reloadAllNodes();
  await app.listen({ port: Number(process.env.PORT || 3001), host: '0.0.0.0' });
  writeLog('INFO', 'SYSTEM', `VaultCloud Core запущен (порт ${process.env.PORT || 3001})`, {
    tgNodes: tgEngine.getNodesStatus().length,
    services: pluginEngine.getActivePluginSlugs(),
    l1CacheMb: Math.round(L1_CACHE_MAX_BYTES / 1024 / 1024),
  });
}

startServer();

}
import React from 'react';

export const formatBytes = (bytes: number) => {
  if (!bytes) return '0 Б';
  const k = 1024;
  const sizes = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
};

export const formatTime = (sec: number) => {
  if (!sec || !isFinite(sec)) return '0:00';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
};

export const isVideoFile = (f: any) =>
  f?.type === 'file' &&
  (f.mime_type?.startsWith('video/') || /\.(mp4|mkv|webm|mov|avi|m4v)$/i.test(f.name || ''));

export const isAudioFile = (f: any) =>
  f?.type === 'file' &&
  (f.mime_type?.startsWith('audio/') || /\.(mp3|flac|wav|ogg|m4a|aac|opus)$/i.test(f.name || ''));

export const isImageFile = (f: any) =>
  f?.type === 'file' &&
  (f.mime_type?.startsWith('image/') || /\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(f.name || ''));

export const isImageBlob = (f: File) =>
  f.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp)$/i.test(f.name || '');

export const isVideoBlob = (f: File) =>
  f.type.startsWith('video/') || /\.(mp4|mkv|webm|mov|avi|m4v)$/i.test(f.name || '');

export const nodeBadgeStyle = (n: any): React.CSSProperties => {
  if (n.provider === 'plugin' && n.color) return { backgroundColor: n.color };
  if (n.provider === 'tg') return { backgroundColor: '#0ea5e9' };
  if (n.provider === 'st') return { backgroundColor: '#4f46e5' };
  if (n.provider === 'mx') return { backgroundColor: '#0d9488' };
  return { backgroundColor: '#0077FF' };
};

export const nodeBadgeText = (n: any) =>
  n.provider === 'plugin' ? n.badge || 'PL' : String(n.provider || '').toUpperCase();

export const roleMeta = (role?: string): { label: string; cls: string } => {
  if (role === 'hot') return { label: 'HOT', cls: 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30' };
  if (role === 'cold') return { label: 'COLD', cls: 'bg-sky-500/15 text-sky-400 border-sky-500/30' };
  return { label: 'WARM', cls: 'bg-amber-500/15 text-amber-400 border-amber-500/30' };
};

export const parseTagList = (raw: string): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of raw.split(',')) {
    const clean = p.trim().toLowerCase().replace(/^#+/, '').replace(/\s+/g, ' ').slice(0, 40);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 30) break;
  }
  return out;
};

export interface ThumbResult {
  dataBase64: string;
  mimeType: string;
  width: number;
  height: number;
  durationSec?: number;
}

function canvasToThumb(canvas: HTMLCanvasElement, quality = 0.72): { dataBase64: string; mimeType: string } | null {
  try {
    let mime = 'image/webp';
    let url = canvas.toDataURL(mime, quality);
    if (!url.startsWith('data:image/webp')) {
      mime = 'image/jpeg';
      url = canvas.toDataURL(mime, quality);
    }
    const idx = url.indexOf(',');
    if (idx === -1) return null;
    return { dataBase64: url.slice(idx + 1), mimeType: mime };
  } catch {
    return null;
  }
}

function fitSize(w: number, h: number, maxSide: number) {
  if (w <= maxSide && h <= maxSide) return { w: Math.max(1, Math.round(w)), h: Math.max(1, Math.round(h)) };
  const scale = maxSide / Math.max(w, h);
  return { w: Math.max(1, Math.round(w * scale)), h: Math.max(1, Math.round(h * scale)) };
}

export function captureVideoFrameFromElement(video: HTMLVideoElement, maxSide = 320, quality = 0.74): ThumbResult | null {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return null;
  const { w, h } = fitSize(vw, vh, maxSide);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(video, 0, 0, w, h);
  const encoded = canvasToThumb(canvas, quality);
  if (!encoded) return null;
  return {
    ...encoded,
    width: vw,
    height: vh,
    durationSec: Number.isFinite(video.duration) ? Math.round(video.duration) : undefined,
  };
}

export async function captureImageThumbnail(
  source: File | Blob | HTMLImageElement,
  maxSide = 320,
  quality = 0.74
): Promise<ThumbResult | null> {
  try {
    let sw = 0, sh = 0;
    let drawSource: CanvasImageSource;
    let cleanup: (() => void) | null = null;

    if (source instanceof HTMLImageElement) {
      sw = source.naturalWidth;
      sh = source.naturalHeight;
      drawSource = source;
    } else if (typeof createImageBitmap === 'function') {
      const bmp = await createImageBitmap(source);
      sw = bmp.width;
      sh = bmp.height;
      drawSource = bmp;
      cleanup = () => bmp.close();
    } else {
      const url = URL.createObjectURL(source);
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = reject;
        el.src = url;
      });
      sw = img.naturalWidth;
      sh = img.naturalHeight;
      drawSource = img;
      cleanup = () => URL.revokeObjectURL(url);
    }

    if (!sw || !sh) { cleanup?.(); return null; }
    const { w, h } = fitSize(sw, sh, maxSide);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) { cleanup?.(); return null; }
    ctx.drawImage(drawSource, 0, 0, w, h);
    cleanup?.();
    const encoded = canvasToThumb(canvas, quality);
    if (!encoded) return null;
    return { ...encoded, width: sw, height: sh };
  } catch {
    return null;
  }
}

export function captureVideoThumbnail(file: File, maxSide = 320, quality = 0.74): Promise<ThumbResult | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    let done = false;

    const finish = (res: ThumbResult | null) => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      video.pause();
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
      resolve(res);
    };

    const timer = window.setTimeout(() => finish(null), 8000);

    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';

    video.onloadedmetadata = () => {
      const target = Number.isFinite(video.duration) && video.duration > 0
        ? Math.min(2, Math.max(0.2, video.duration * 0.1))
        : 0.2;
      try {
        video.currentTime = target;
      } catch {
        finish(captureVideoFrameFromElement(video, maxSide, quality));
      }
    };

    video.onseeked = () => finish(captureVideoFrameFromElement(video, maxSide, quality));
    video.onloadeddata = () => {
      if (video.currentTime === 0) {
        const res = captureVideoFrameFromElement(video, maxSide, quality);
        if (res && !Number.isFinite(video.duration)) finish(res);
      }
    };
    video.onerror = () => finish(null);
    video.src = url;
  });
}

export const BLANK_PLUGIN_CODE = `// Доступно в ctx:
// ctx.fetch(url, init)       — fetch с таймаутом (из настроек сервиса/ноды)
// ctx.assertOk(res, label)   — бросает ошибку при !res.ok и возвращает text
// ctx.uuid()                 — случайный UUID
// ctx.sleep(ms)              — пауза
// ctx.redis.{get,set,del}    — кэш ссылок в Redis
// ctx.log(level, msg, meta)  — запись в журнал системы
// ctx.config                 — общие настройки кластера
// ctx.crypto                 — Node.js crypto

return {
  async test(node, ctx) {
    return { ok: true };
  },
  async upload(buf, chunkIndex, node, ctx) {
    throw new Error('Реализуйте upload()');
  },
  async download(meta, node, ctx) {
    throw new Error('Реализуйте download()');
  },
  async remove(meta, node, ctx) {
    // необязательно
  },
};`;

export const BLANK_PLUGIN_FIELDS = JSON.stringify(
  [
    { key: 'apiUrl', label: 'API URL', type: 'text', default: 'https://example.com/api', required: true },
    { key: 'token', label: 'Токен доступа', type: 'password', placeholder: '...', required: true },
    { key: 'channelId', label: 'ID канала / папки', type: 'text', required: true },
  ],
  null,
  2
);
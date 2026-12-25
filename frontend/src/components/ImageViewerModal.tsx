import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
  X, ChevronLeft, ChevronRight, ZoomIn, ZoomOut,
  RotateCw, Maximize, Minimize, Download, Play, Pause,
  Info, Image as ImageIcon,
} from 'lucide-react';
import { formatBytes, captureImageThumbnail } from '../utils';

export default function ImageViewerModal({
  file,
  images,
  token,
  onSelectFile,
  onThumbSaved,
  onClose,
}: {
  file: any;
  images: any[];
  token: string;
  onSelectFile: (f: any) => void;
  onThumbSaved?: (fileId: string) => void;
  onClose: () => void;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const hideControlsTimerRef = useRef<number | null>(null);

  const [scale, setScale] = useState(1);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  const [isPanning, setIsPanning] = useState(false);
  const [panStart, setPanStart] = useState({ x: 0, y: 0 });
  const [rotation, setRotation] = useState(0);
  const [showControls, setShowControls] = useState(true);
  const [showDetails, setShowDetails] = useState(false);
  const [isSlideshow, setIsSlideshow] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);

  const curIdx = useMemo(() => images.findIndex((x) => x.id === file.id), [images, file.id]);

  const pokeControls = useCallback(() => {
    setShowControls(true);
    if (hideControlsTimerRef.current) window.clearTimeout(hideControlsTimerRef.current);
    hideControlsTimerRef.current = window.setTimeout(() => {
      if (!isSlideshow && scale === 1) setShowControls(false);
    }, 3200);
  }, [isSlideshow, scale]);

  useEffect(() => {
    setScale(1);
    setPos({ x: 0, y: 0 });
    setRotation(0);
    setNaturalSize(null);
    pokeControls();
  }, [file.id, pokeControls]);

  // Предзапрос только соседних ±1 фото
  useEffect(() => {
    if (curIdx < 0 || images.length <= 1) return;
    const toPreload = [images[curIdx + 1], images[curIdx - 1]].filter(Boolean);
    for (const img of toPreload) {
      const p = new Image();
      p.src = `/api/files/${img.id}/stream?token=${token}`;
    }
  }, [curIdx, images, token]);

  useEffect(() => {
    if (!isSlideshow || images.length <= 1) return;
    const t = window.setInterval(() => {
      const nextIdx = (curIdx + 1) % images.length;
      onSelectFile(images[nextIdx]);
    }, 3500);
    return () => window.clearInterval(t);
  }, [isSlideshow, curIdx, images, onSelectFile]);

  useEffect(() => {
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  const goNext = useCallback(() => {
    if (curIdx >= 0 && curIdx + 1 < images.length) onSelectFile(images[curIdx + 1]);
    else if (curIdx >= 0 && isSlideshow) onSelectFile(images[0]);
  }, [curIdx, images, onSelectFile, isSlideshow]);

  const goPrev = useCallback(() => {
    if (curIdx > 0) onSelectFile(images[curIdx - 1]);
  }, [curIdx, images, onSelectFile]);

  const zoomIn = useCallback(() => setScale((s) => Math.min(4, Number((s * 1.3).toFixed(2)))), []);
  const zoomOut = useCallback(() => {
    setScale((s) => {
      const next = Math.max(1, Number((s / 1.3).toFixed(2)));
      if (next === 1) setPos({ x: 0, y: 0 });
      return next;
    });
  }, []);

  const resetTransform = () => {
    setScale(1);
    setPos({ x: 0, y: 0 });
    setRotation(0);
  };
  const rotateClockwise = () => setRotation((r) => (r + 90) % 360);

  const toggleFullscreen = () => {
    if (!document.fullscreenElement) boxRef.current?.requestFullscreen().catch(() => {});
    else document.exitFullscreen().catch(() => {});
  };

  // Нативный wheel с { passive: false } — без предупреждения Chrome в консоли
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (e.deltaY < 0) zoomIn();
      else zoomOut();
      pokeControls();
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoomIn, zoomOut, pokeControls]);

  const onMouseDown = (e: React.MouseEvent) => {
    if (scale <= 1) return;
    setIsPanning(true);
    setPanStart({ x: e.clientX - pos.x, y: e.clientY - pos.y });
  };

  const onMouseMove = (e: React.MouseEvent) => {
    pokeControls();
    if (!isPanning || scale <= 1) return;
    setPos({ x: e.clientX - panStart.x, y: e.clientY - panStart.y });
  };

  const onMouseUp = () => setIsPanning(false);

  const onTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length === 1) {
      touchStartRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    }
  };

  const onTouchEnd = (e: React.TouchEvent) => {
    if (!touchStartRef.current || scale > 1) return;
    const dx = e.changedTouches[0].clientX - touchStartRef.current.x;
    const dy = e.changedTouches[0].clientY - touchStartRef.current.y;
    if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy)) {
      if (dx < 0) goNext();
      else goPrev();
    }
    touchStartRef.current = null;
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;

      switch (e.key) {
        case 'ArrowRight': e.preventDefault(); goNext(); break;
        case 'ArrowLeft': e.preventDefault(); goPrev(); break;
        case 'ArrowUp': case '+': case '=': e.preventDefault(); zoomIn(); break;
        case 'ArrowDown': case '-': case '_': e.preventDefault(); zoomOut(); break;
        case '0': e.preventDefault(); resetTransform(); break;
        case 'r': case 'R': case 'к': case 'К': e.preventDefault(); rotateClockwise(); break;
        case 'f': case 'F': case 'а': case 'А': e.preventDefault(); toggleFullscreen(); break;
        case 'i': case 'I': case 'ш': case 'Ш': e.preventDefault(); setShowDetails((v) => !v); break;
        case ' ':
          e.preventDefault();
          setIsSlideshow((v) => !v);
          break;
        case 'Escape':
          if (!document.fullscreenElement) onClose();
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [goNext, goPrev, zoomIn, zoomOut, onClose]);

  const streamSrc = `/api/files/${file.id}/stream?token=${token}`;
  const downloadUrl = `/api/files/${file.id}/stream?download=1&token=${token}`;

  return (
    <div
      ref={boxRef}
      onMouseMove={pokeControls}
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
      className="fixed inset-0 z-50 bg-black/95 select-none flex flex-col justify-between overflow-hidden"
    >
      <div
        className={`relative z-20 px-4 py-3 bg-gradient-to-b from-black/85 via-black/40 to-transparent flex items-center justify-between gap-3 text-white transition-opacity duration-200 ${
          showControls ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="text-xs font-mono px-2 py-0.5 rounded bg-white/10 text-zinc-300 shrink-0">
            {curIdx >= 0 ? `${curIdx + 1} / ${images.length}` : 'Фото'}
          </span>
          <span className="font-medium text-sm truncate drop-shadow">{file.name}</span>
          {naturalSize && (
            <span className="hidden md:inline text-[11px] text-zinc-400 font-mono shrink-0">
              {naturalSize.w}×{naturalSize.h} • {formatBytes(file.size_bytes)}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            onClick={() => setIsSlideshow(!isSlideshow)}
            title={isSlideshow ? 'Остановить слайдшоу (Пробел)' : 'Слайдшоу (Пробел)'}
            className={`p-2 rounded-xl border transition ${
              isSlideshow
                ? 'bg-blue-600 border-blue-500 text-white'
                : 'border-white/10 bg-white/5 hover:bg-white/15 text-zinc-300'
            }`}
          >
            {isSlideshow ? <Pause size={16} /> : <Play size={16} className="ml-0.5" />}
          </button>

          <button
            onClick={rotateClockwise}
            title="Повернуть на 90° (R)"
            className="p-2 rounded-xl border border-white/10 bg-white/5 hover:bg-white/15 text-zinc-300"
          >
            <RotateCw size={16} />
          </button>

          <div className="hidden sm:flex items-center gap-1 border border-white/10 bg-white/5 rounded-xl p-0.5">
            <button onClick={zoomOut} disabled={scale <= 1} title="Уменьшить (-)" className="p-1.5 rounded-lg hover:bg-white/15 disabled:opacity-30">
              <ZoomOut size={15} />
            </button>
            <button onClick={resetTransform} title="Сбросить масштаб (0)" className="px-1.5 text-xs font-mono text-zinc-300 hover:text-white">
              {Math.round(scale * 100)}%
            </button>
            <button onClick={zoomIn} disabled={scale >= 4} title="Увеличить (+)" className="p-1.5 rounded-lg hover:bg-white/15 disabled:opacity-30">
              <ZoomIn size={15} />
            </button>
          </div>

          <button
            onClick={() => setShowDetails(!showDetails)}
            title="Сведения о фото (I)"
            className={`p-2 rounded-xl border transition ${
              showDetails
                ? 'bg-white/25 border-white/30 text-white'
                : 'border-white/10 bg-white/5 hover:bg-white/15 text-zinc-300'
            }`}
          >
            <Info size={16} />
          </button>

          <a
            href={downloadUrl}
            download={file.name}
            title="Скачать оригинал"
            className="p-2 rounded-xl border border-white/10 bg-white/5 hover:bg-white/15 text-zinc-300"
          >
            <Download size={16} />
          </a>

          <button
            onClick={toggleFullscreen}
            title="Полноэкранный режим (F)"
            className="p-2 rounded-xl border border-white/10 bg-white/5 hover:bg-white/15 text-zinc-300"
          >
            {isFullscreen ? <Minimize size={16} /> : <Maximize size={16} />}
          </button>

          <button
            onClick={onClose}
            title="Закрыть (Esc)"
            className="p-2 rounded-xl border border-white/10 bg-white/5 hover:bg-white/20 text-white ml-1"
          >
            <X size={18} />
          </button>
        </div>
      </div>

      <div
        className="relative flex-1 flex items-center justify-center p-2 sm:p-6 overflow-hidden cursor-grab active:cursor-grabbing"
        onMouseDown={onMouseDown}
        onMouseMove={onMouseMove}
        onMouseUp={onMouseUp}
        onClick={(e) => {
          if (e.target === e.currentTarget && scale === 1) onClose();
        }}
      >
        <img
          src={streamSrc}
          alt={file.name}
          draggable={false}
          onLoad={async (e) => {
            const img = e.currentTarget;
            setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
            if (!file.has_thumb && img.naturalWidth > 0) {
              const thumb = await captureImageThumbnail(img, 320, 0.74);
              if (thumb) {
                fetch(`/api/files/${file.id}/thumbnail`, {
                  method: 'PUT',
                  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
                  body: JSON.stringify(thumb),
                }).then(() => onThumbSaved?.(file.id)).catch(() => {});
              }
            }
          }}
          style={{
            transform: `translate(${pos.x}px, ${pos.y}px) scale(${scale}) rotate(${rotation}deg)`,
            transition: isPanning ? 'none' : 'transform 0.15s ease-out',
            maxHeight: '88vh',
            maxWidth: '92vw',
          }}
          className="object-contain rounded-lg shadow-2xl pointer-events-auto select-none"
        />

        {curIdx > 0 && (
          <button
            onClick={(e) => { e.stopPropagation(); goPrev(); }}
            className={`absolute left-3 sm:left-6 top-1/2 -translate-y-1/2 p-3 rounded-full bg-black/60 hover:bg-black/90 border border-white/15 text-white transition-opacity duration-200 z-20 ${
              showControls ? 'opacity-100' : 'opacity-0 pointer-events-none'
            }`}
          >
            <ChevronLeft size={24} />
          </button>
        )}

        {curIdx >= 0 && curIdx + 1 < images.length && (
          <button
            onClick={(e) => { e.stopPropagation(); goNext(); }}
            className={`absolute right-3 sm:right-6 top-1/2 -translate-y-1/2 p-3 rounded-full bg-black/60 hover:bg-black/90 border border-white/15 text-white transition-opacity duration-200 z-20 ${
              showControls ? 'opacity-100' : 'opacity-0 pointer-events-none'
            }`}
          >
            <ChevronRight size={24} />
          </button>
        )}
      </div>

      {showDetails && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="absolute top-16 right-4 z-30 w-72 bg-zinc-900/90 border border-zinc-700/80 rounded-2xl p-4 text-xs font-mono text-zinc-200 backdrop-blur-md shadow-2xl space-y-2.5 select-text"
        >
          <div className="flex justify-between items-center border-b border-zinc-800 pb-2">
            <span className="font-semibold text-white flex items-center gap-1.5"><Info size={14} className="text-blue-400" /> Свойства файла</span>
            <button onClick={() => setShowDetails(false)} className="text-zinc-400 hover:text-white"><X size={14} /></button>
          </div>
          <div className="space-y-1.5 text-[11px]">
            <div className="text-white font-medium break-all">{file.name}</div>
            {file.description && <div className="text-zinc-400 italic font-sans">{file.description}</div>}
            <div className="flex justify-between pt-1 border-t border-zinc-800/60"><span className="text-zinc-400">Размер</span><span>{formatBytes(file.size_bytes)}</span></div>
            {naturalSize && <div className="flex justify-between"><span className="text-zinc-400">Разрешение</span><span className="text-sky-300">{naturalSize.w} × {naturalSize.h} px</span></div>}
            <div className="flex justify-between"><span className="text-zinc-400">Чанков</span><span>{file.chunks_count || 1}</span></div>
            <div className="flex justify-between"><span className="text-zinc-400">Дата</span><span className="text-zinc-400">{new Date(file.created_at).toLocaleString('ru-RU')}</span></div>
          </div>

          {(file.tags || []).length > 0 && (
            <div className="pt-2 border-t border-zinc-800/60 space-y-1">
              <span className="text-[10px] text-zinc-400 block uppercase">Теги</span>
              <div className="flex flex-wrap gap-1">
                {file.tags.map((t: string) => (
                  <span key={t} className="px-1.5 py-0.5 rounded-full bg-indigo-500/20 text-indigo-300 text-[10px]">#{t}</span>
                ))}
              </div>
            </div>
          )}

          <div className="pt-2 border-t border-zinc-800/60 space-y-1">
            <span className="text-[10px] text-zinc-400 block uppercase">Зеркала</span>
            <div className="flex flex-wrap gap-1">
              {file.has_tg && <span className="px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-400 text-[10px]">TG</span>}
              {(file.plugin_badges || []).map((pb: any) => (
                <span key={pb.slug} className="px-1.5 py-0.5 rounded text-white text-[10px]" style={{ backgroundColor: pb.color || '#8b5cf6' }}>
                  {pb.badge}
                </span>
              ))}
            </div>
          </div>
        </div>
      )}

      {images.length > 1 && (
        <div
          className={`relative z-20 px-4 py-2 bg-gradient-to-t from-black/85 via-black/40 to-transparent flex items-center justify-center gap-2 overflow-x-auto transition-opacity duration-200 ${
            showControls ? 'opacity-100' : 'opacity-0 pointer-events-none'
          }`}
        >
          {images.map((img) => {
            const isCur = img.id === file.id;
            return (
              <button
                key={img.id}
                onClick={() => onSelectFile(img)}
                title={img.name}
                className={`w-12 h-10 rounded-lg overflow-hidden shrink-0 border flex items-center justify-center bg-zinc-900/80 transition ${
                  isCur ? 'border-blue-500 ring-2 ring-blue-500/40 scale-105' : 'border-white/15 opacity-60 hover:opacity-100'
                }`}
              >
                {img.has_thumb ? (
                  <img
                    src={`/api/files/${img.id}/thumbnail?token=${token}`}
                    alt=""
                    className="w-full h-full object-cover"
                    loading="lazy"
                  />
                ) : (
                  <ImageIcon size={16} className="text-emerald-400/70" />
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
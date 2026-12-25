import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  FileVideo, X, SkipBack, Pause, Play, SkipForward,
  VolumeX, Volume2, PictureInPicture2, Maximize, Minimize,
  Camera, Check, RotateCcw, Bug, RefreshCw, AlertTriangle,
} from 'lucide-react';
import { formatTime, captureVideoFrameFromElement } from '../utils';

interface BufferedRange { startPct: number; widthPct: number; startSec: number; endSec: number; }
interface DebugPayload {
  totalChunks: number;
  chunkSizeBytes: number;
  totalSizeBytes: number;
  l1Cache: { usedMb: number; maxMb: number; chunksCount: number; hits: number };
  active: Array<{ chunkIndex: number; source: string; elapsedMs: number; urgent: boolean }>;
  events: Array<{ ts: number; kind: string; chunk?: number; source?: string; ms?: number; mbps?: number; detail: string }>;
}

const progressKey = (id: string) => `vc_watch_${id}`;
const PLAYER_PREFS_KEY = 'vc_player_prefs';
const READY_LABELS = ['NOTHING', 'METADATA', 'CURRENT', 'FUTURE', 'ENOUGH'];
const NET_LABELS = ['EMPTY', 'IDLE', 'LOADING', 'NO_SRC'];

function readSavedPosition(file: any): number {
  const fromDb = Number(file?.watch_position_sec || 0);
  let fromLs = 0;
  try { fromLs = Number(localStorage.getItem(progressKey(file.id)) || 0); } catch {}
  return Math.max(Number.isFinite(fromDb) ? fromDb : 0, Number.isFinite(fromLs) ? fromLs : 0);
}

function readPlayerPrefs(): { volume: number; muted: boolean; speed: number } {
  try {
    const raw = localStorage.getItem(PLAYER_PREFS_KEY);
    if (raw) {
      const p = JSON.parse(raw);
      return {
        volume: Number.isFinite(p.volume) ? Math.max(0, Math.min(1, p.volume)) : 1,
        muted: Boolean(p.muted),
        speed: [0.5, 0.75, 1, 1.25, 1.5, 2].includes(Number(p.speed)) ? Number(p.speed) : 1,
      };
    }
  } catch {}
  return { volume: 1, muted: false, speed: 1 };
}

function savePlayerPrefs(patch: Partial<{ volume: number; muted: boolean; speed: number }>) {
  try {
    const cur = readPlayerPrefs();
    localStorage.setItem(PLAYER_PREFS_KEY, JSON.stringify({ ...cur, ...patch }));
  } catch {}
}

const evColor = (kind: string) => {
  if (kind === 'ok') return 'text-emerald-400';
  if (kind === 'l1') return 'text-lime-300';
  if (kind === 'redis') return 'text-cyan-300';
  if (kind === 'hedge') return 'text-amber-300';
  if (kind === 'fail') return 'text-red-400';
  if (kind === 'abort') return 'text-orange-300';
  if (kind === 'range') return 'text-sky-300';
  return 'text-zinc-300';
};

export default function VideoPlayerModal({
  file, playlist, token, onSelectFile, onThumbSaved, onProgressSaved, onClose,
}: {
  file: any;
  playlist: any[];
  token: string;
  onSelectFile: (f: any) => void;
  onThumbSaved?: (fileId: string, durationSec?: number) => void;
  onProgressSaved?: (fileId: string, sec: number) => void;
  onClose: () => void;
}) {
  const initialPrefs = useRef(readPlayerPrefs());
  const videoRef = useRef<HTMLVideoElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const progressBarRef = useRef<HTMLDivElement>(null);
  const hideTimerRef = useRef<number | null>(null);
  const clickTimerRef = useRef<number | null>(null);
  const resumeHideTimerRef = useRef<number | null>(null);
  const autoRecoverTimerRef = useRef<number | null>(null);
  const autoRecoverCountRef = useRef<number>(0);
  const lastKnownTimeRef = useRef<number>(0);
  const openedAtRef = useRef<number>(Date.now());
  const autoThumbDoneRef = useRef<Set<string>>(new Set());
  const lastPrefetchChunkRef = useRef<number>(-1);
  const lastSavedSecRef = useRef<number>(-1);
  const fileIdRef = useRef<string>(file.id);
  const durationRef = useRef<number>(0);

  const [playing, setPlaying] = useState(true);
  const [buffering, setBuffering] = useState(true);
  const [fatalErr, setFatalErr] = useState<string | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [bufferedRanges, setBufferedRanges] = useState<BufferedRange[]>([]);
  const [startupMs, setStartupMs] = useState<number | null>(null);
  const [speed, setSpeed] = useState(initialPrefs.current.speed);
  const [muted, setMuted] = useState(initialPrefs.current.muted);
  const [volume, setVolume] = useState(initialPrefs.current.volume);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showControls, setShowControls] = useState(true);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [hoverRatio, setHoverRatio] = useState<number | null>(null);
  const [thumbStatus, setThumbStatus] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [resumeSec, setResumeSec] = useState<number | null>(null);
  const [srcNonce, setSrcNonce] = useState(0);

  // Режим отладки (DBG / клавиша D)
  const [showDebug, setShowDebug] = useState(false);
  const [debugData, setDebugData] = useState<DebugPayload | null>(null);
  const [browserLog, setBrowserLog] = useState<string[]>([]);
  const [videoStates, setVideoStates] = useState({ ready: 0, net: 0, err: '' });

  const curIdx = playlist.findIndex((x) => x.id === file.id);

  const pushBrowserLog = useCallback((msg: string) => {
    const t = new Date().toLocaleTimeString('ru-RU');
    setBrowserLog((prev) => [`${t} ${msg}`, ...prev].slice(0, 12));
  }, []);

  const pokeControls = useCallback(() => {
    setShowControls(true);
    if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
    hideTimerRef.current = window.setTimeout(() => setShowControls(false), 2800);
  }, []);

  const authFetch = useCallback((url: string, opts: RequestInit = {}) => {
    return fetch(url, {
      ...opts,
      headers: { ...(opts.headers || {}), Authorization: `Bearer ${token}` },
    }).catch(() => {});
  }, [token]);

  const persistProgress = useCallback((targetFileId: string, secRaw: number, totalDur: number, force = false) => {
    const clean = Math.max(0, Math.floor(secRaw || 0));
    const finished = totalDur > 30 && (clean >= totalDur - 15 || clean / totalDur >= 0.96);
    const value = finished ? 0 : (clean >= 10 ? clean : 0);

    if (!force && Math.abs(value - lastSavedSecRef.current) < 4) return;
    lastSavedSecRef.current = value;

    try {
      if (value > 0) localStorage.setItem(progressKey(targetFileId), String(value));
      else localStorage.removeItem(progressKey(targetFileId));
    } catch {}

    onProgressSaved?.(targetFileId, value);
    fetch(`/api/nodes/${targetFileId}`, {
      method: 'PATCH',
      keepalive: true,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ watch_position_sec: value }),
    }).catch(() => {});
  }, [token, onProgressSaved]);

  // Опрос /stream-debug ТОЛЬКО когда открыта панель отладки
  useEffect(() => {
    if (!showDebug) return;
    let alive = true;
    let timer: number | null = null;

    const poll = async () => {
      try {
        const res = await fetch(`/api/files/${file.id}/stream-debug`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.ok && alive) setDebugData(await res.json());
      } catch {}
      const v = videoRef.current;
      if (v && alive) {
        setVideoStates({
          ready: v.readyState,
          net: v.networkState,
          err: v.error ? `code=${v.error.code} ${v.error.message || ''}` : '',
        });
      }
      if (alive) timer = window.setTimeout(poll, 900);
    };
    poll();
    return () => { alive = false; if (timer) window.clearTimeout(timer); };
  }, [showDebug, file.id, token]);

  useEffect(() => {
    fileIdRef.current = file.id;
    durationRef.current = Number(file.duration_sec || 0);
    openedAtRef.current = Date.now();
    lastPrefetchChunkRef.current = 0;
    lastSavedSecRef.current = -1;
    lastKnownTimeRef.current = 0;
    autoRecoverCountRef.current = 0;

    setCurrentTime(0); setDuration(0); setBufferedEnd(0); setBufferedRanges([]);
    setStartupMs(null); setBuffering(true); setPlaying(true); setThumbStatus('idle');
    setFatalErr(null); setBrowserLog([]); setDebugData(null); setSrcNonce(0);

    const saved = readSavedPosition(file);
    const knownDur = Number(file.duration_sec || 0);
    const isValidResume = saved >= 10 && (!knownDur || (saved < knownDur - 15 && saved / knownDur < 0.96));
    setResumeSec(isValidResume ? saved : null);

    if (resumeHideTimerRef.current) window.clearTimeout(resumeHideTimerRef.current);
    if (autoRecoverTimerRef.current) window.clearTimeout(autoRecoverTimerRef.current);
    if (isValidResume) {
      resumeHideTimerRef.current = window.setTimeout(() => setResumeSec(null), 15000);
    }

    pokeControls();
    authFetch(`/api/files/${file.id}/warmup`, { method: 'POST' });

    if (isValidResume && knownDur > 0 && Number(file.chunks_count || 0) > 1) {
      const estChunk = Math.max(0, Math.min(Number(file.chunks_count) - 1, Math.floor((saved / knownDur) * Number(file.chunks_count))));
      authFetch(`/api/files/${file.id}/prefetch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fromChunk: estChunk }),
      });
    }

    return () => {
      const tSave = Math.max(videoRef.current?.currentTime || 0, lastKnownTimeRef.current || 0);
      if (tSave >= 10) {
        persistProgress(file.id, tSave, videoRef.current?.duration || durationRef.current, true);
      }
      if (resumeHideTimerRef.current) window.clearTimeout(resumeHideTimerRef.current);
      if (autoRecoverTimerRef.current) window.clearTimeout(autoRecoverTimerRef.current);
    };
  }, [file.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const timer = window.setInterval(() => {
      const v = videoRef.current;
      if (!v || v.paused || v.currentTime < 10) return;
      persistProgress(fileIdRef.current, v.currentTime, v.duration || durationRef.current, false);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [persistProgress]);

  useEffect(() => {
    const v = videoRef.current;
    return () => {
      if (v) {
        try { v.pause(); v.removeAttribute('src'); v.load(); } catch {}
      }
    };
  }, []);

  useEffect(() => {
    const onFs = () => { setIsFullscreen(Boolean(document.fullscreenElement)); pokeControls(); };
    document.addEventListener('fullscreenchange', onFs);
    return () => {
      document.removeEventListener('fullscreenchange', onFs);
      if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
      if (clickTimerRef.current) window.clearTimeout(clickTimerRef.current);
    };
  }, [pokeControls]);

  const updateBuffer = () => {
    const v = videoRef.current;
    if (!v) return;
    if (!v.buffered.length) { setBufferedEnd(0); setBufferedRanges([]); return; }
    const dur = v.duration || duration || 0;
    let end = 0;
    const ranges: BufferedRange[] = [];
    for (let i = 0; i < v.buffered.length; i++) {
      const s = v.buffered.start(i);
      const e = v.buffered.end(i);
      if (dur > 0) ranges.push({ startPct: Math.min(100, (s / dur) * 100), widthPct: Math.min(100, ((e - s) / dur) * 100), startSec: s, endSec: e });
      if (s <= v.currentTime + 0.5 && e >= v.currentTime) end = e;
    }
    setBufferedEnd(end);
    setBufferedRanges(ranges);
  };

  const saveCurrentFrameAsThumb = useCallback(async (isAuto = false) => {
    const v = videoRef.current;
    if (!v || v.readyState < 2) return;
    const thumb = captureVideoFrameFromElement(v, 320, 0.74);
    if (!thumb) return;
    if (!isAuto) setThumbStatus('saving');
    try {
      const res = await fetch(`/api/files/${file.id}/thumbnail`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(thumb),
      });
      if (res.ok) {
        autoThumbDoneRef.current.add(file.id);
        onThumbSaved?.(file.id, thumb.durationSec);
        if (!isAuto) {
          setThumbStatus('saved');
          window.setTimeout(() => setThumbStatus('idle'), 2000);
        }
      } else if (!isAuto) {
        setThumbStatus('idle');
      }
    } catch {
      if (!isAuto) setThumbStatus('idle');
    }
  }, [file.id, token, onThumbSaved]);

  const prefetchForTime = useCallback((sec: number) => {
    const totalChunks = Number(file.chunks_count || 0);
    const dur = duration || durationRef.current;
    if (totalChunks <= 1 || !dur) return;
    const estChunk = Math.max(0, Math.min(totalChunks - 1, Math.floor((sec / dur) * totalChunks)));
    if (estChunk === lastPrefetchChunkRef.current) return;
    lastPrefetchChunkRef.current = estChunk;
    authFetch(`/api/files/${file.id}/prefetch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fromChunk: estChunk }),
    });
  }, [file.id, file.chunks_count, duration, authFetch]);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) { v.play().catch(() => {}); setPlaying(true); }
    else { v.pause(); setPlaying(false); }
    pokeControls();
  }, [pokeControls]);

  const seekTo = useCallback((sec: number) => {
    const v = videoRef.current;
    if (!v) return;
    const dur = duration || v.duration || durationRef.current || 0;
    const t = Math.max(0, dur ? Math.min(dur, sec) : sec);
    lastKnownTimeRef.current = t;
    setFatalErr(null);
    prefetchForTime(t);
    v.currentTime = t;
    setCurrentTime(t);
    pokeControls();
  }, [duration, pokeControls, prefetchForTime]);

  const reconnectStream = useCallback((e?: React.MouseEvent, targetSec?: number) => {
    e?.stopPropagation();
    const v = videoRef.current;
    if (!v) return;
    const t = targetSec !== undefined ? targetSec : (lastKnownTimeRef.current || v.currentTime || currentTime || 0);
    lastKnownTimeRef.current = t;
    setFatalErr(null);
    pushBrowserLog(`reconnect @ ${formatTime(t)}`);
    setBuffering(true);
    prefetchForTime(t);
    const restore = () => {
      v.removeEventListener('loadedmetadata', restore);
      try { v.currentTime = t; v.play().catch(() => {}); } catch {}
    };
    v.addEventListener('loadedmetadata', restore);
    setSrcNonce((n) => n + 1);
  }, [currentTime, prefetchForTime, pushBrowserLog]);

  const skipBrokenSection = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    autoRecoverCountRef.current = 0;
    const baseSec = lastKnownTimeRef.current || currentTime || 0;
    const dur = duration || durationRef.current || 0;
    const nextSec = dur ? Math.min(Math.max(0, dur - 5), baseSec + 30) : baseSec + 30;
    reconnectStream(undefined, nextSec);
  }, [currentTime, duration, reconnectStream]);

  const applyResume = useCallback((e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (resumeSec === null) return;
    const target = resumeSec;
    setResumeSec(null);
    if (resumeHideTimerRef.current) window.clearTimeout(resumeHideTimerRef.current);
    seekTo(target);
    videoRef.current?.play().catch(() => {});
  }, [resumeSec, seekTo]);

  const dismissResume = useCallback((e?: React.MouseEvent) => {
    e?.stopPropagation();
    setResumeSec(null);
    if (resumeHideTimerRef.current) window.clearTimeout(resumeHideTimerRef.current);
    persistProgress(file.id, 0, durationRef.current, true);
  }, [file.id, persistProgress]);

  const changeVolume = useCallback((val: number) => {
    const next = Math.max(0, Math.min(1, val));
    setVolume(next); setMuted(next === 0);
    savePlayerPrefs({ volume: next, muted: next === 0 });
    if (videoRef.current) { videoRef.current.volume = next; videoRef.current.muted = next === 0; }
    pokeControls();
  }, [pokeControls]);

  const toggleMute = useCallback(() => {
    setMuted((prev) => {
      const next = !prev;
      savePlayerPrefs({ muted: next });
      if (videoRef.current) videoRef.current.muted = next;
      return next;
    });
    pokeControls();
  }, [pokeControls]);

  const changeSpeed = (s: number) => {
    setSpeed(s);
    savePlayerPrefs({ speed: s });
    if (videoRef.current) videoRef.current.playbackRate = s;
  };

  const toggleFullscreen = useCallback(() => {
    if (!document.fullscreenElement) boxRef.current?.requestFullscreen().catch(() => {});
    else document.exitFullscreen().catch(() => {});
    pokeControls();
  }, [pokeControls]);

  const handleVideoClick = () => {
    if (clickTimerRef.current) {
      window.clearTimeout(clickTimerRef.current); clickTimerRef.current = null;
      toggleFullscreen(); return;
    }
    clickTimerRef.current = window.setTimeout(() => {
      clickTimerRef.current = null; togglePlay();
    }, 220);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      switch (e.key.toLowerCase()) {
        case ' ': case 'k': e.preventDefault(); togglePlay(); break;
        case 'f': e.preventDefault(); toggleFullscreen(); break;
        case 'm': e.preventDefault(); toggleMute(); break;
        case 'd': e.preventDefault(); setShowDebug((x) => !x); break;
        case 'arrowleft': case 'j': e.preventDefault(); seekTo((videoRef.current?.currentTime || 0) - 10); break;
        case 'arrowright': case 'l': e.preventDefault(); seekTo((videoRef.current?.currentTime || 0) + 10); break;
        case 'arrowup': e.preventDefault(); changeVolume((muted ? 0 : volume) + 0.05); break;
        case 'arrowdown': e.preventDefault(); changeVolume((muted ? 0 : volume) - 0.05); break;
        case 'escape': if (!document.fullscreenElement) onClose(); break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [togglePlay, toggleFullscreen, toggleMute, seekTo, changeVolume, muted, volume, onClose]);

  const getRatio = (x: number) => {
    const el = progressBarRef.current;
    if (!el) return 0;
    const r = el.getBoundingClientRect();
    return r.width ? Math.max(0, Math.min(1, (x - r.left) / r.width)) : 0;
  };

  const controlsVisible = showControls || !playing || isScrubbing || resumeSec !== null || showDebug || Boolean(fatalErr);
  const progressPct = duration ? Math.min(100, (currentTime / duration) * 100) : 0;
  const posterUrl = file.has_thumb ? `/api/files/${file.id}/thumbnail?token=${token}` : undefined;
  const estChunkNow = duration && (file.chunks_count || 0) > 0
    ? Math.min(Number(file.chunks_count) - 1, Math.floor((currentTime / duration) * Number(file.chunks_count)))
    : 0;
  const streamSrc = `/api/files/${file.id}/stream?token=${token}${srcNonce ? `&r=${srcNonce}` : ''}`;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/95 backdrop-blur-sm flex items-center justify-center p-0 sm:p-4"
      onClick={(e) => { if (e.target === e.currentTarget && !isFullscreen) onClose(); }}
    >
      <div
        ref={boxRef}
        onMouseMove={pokeControls}
        onMouseLeave={() => { if (playing && !isScrubbing && resumeSec === null && !showDebug && !fatalErr) setShowControls(false); }}
        className={`relative bg-black overflow-hidden select-none flex items-center justify-center ${
          isFullscreen
            ? 'w-screen h-screen rounded-none border-0'
            : 'w-full max-w-6xl aspect-video max-h-[90vh] rounded-none sm:rounded-2xl border border-zinc-800 shadow-2xl'
        } ${!controlsVisible ? 'cursor-none' : ''}`}
      >
        <video
          ref={videoRef}
          autoPlay
          playsInline
          preload="auto"
          poster={posterUrl}
          onClick={handleVideoClick}
          onPlay={() => setPlaying(true)}
          onPlaying={() => {
            setBuffering(false);
            setFatalErr(null);
            setPlaying(true);
            autoRecoverCountRef.current = 0;
            pushBrowserLog(`playing @ ${formatTime(videoRef.current?.currentTime || 0)}`);
            if (startupMs === null) setStartupMs(Date.now() - openedAtRef.current);
          }}
          onPause={(e) => {
            setPlaying(false);
            setShowControls(true);
            if (e.currentTarget.currentTime >= 10) {
              persistProgress(file.id, e.currentTarget.currentTime, e.currentTarget.duration || durationRef.current, true);
            }
          }}
          onWaiting={() => { setBuffering(true); pushBrowserLog(`waiting @ ${formatTime(videoRef.current?.currentTime || 0)}`); }}
          onStalled={() => pushBrowserLog(`stalled @ ${formatTime(videoRef.current?.currentTime || 0)}`)}
          onSeeking={() => pushBrowserLog(`seeking -> ${formatTime(videoRef.current?.currentTime || 0)}`)}
          onSeeked={() => { updateBuffer(); pushBrowserLog(`seeked @ ${formatTime(videoRef.current?.currentTime || 0)}`); }}
          onCanPlay={() => setBuffering(false)}
          onError={(e) => {
            const err = e.currentTarget.error;
            const msg = `ERROR code=${err?.code} ${err?.message || ''}`;
            pushBrowserLog(msg);
            if (err?.code === 2 && autoRecoverCountRef.current < 3) {
              const attempt = ++autoRecoverCountRef.current;
              const target = lastKnownTimeRef.current || e.currentTarget.currentTime || 0;
              pushBrowserLog(`auto-recover ${attempt}/3 @ ${formatTime(target)}`);
              if (autoRecoverTimerRef.current) window.clearTimeout(autoRecoverTimerRef.current);
              autoRecoverTimerRef.current = window.setTimeout(() => {
                reconnectStream(undefined, target);
              }, 700);
            } else {
              setBuffering(false);
              setFatalErr(`Не удалось загрузить участок около ${formatTime(lastKnownTimeRef.current || currentTime)} (возможно, битый или недоступный чанк #${estChunkNow})`);
            }
          }}
          onTimeUpdate={(e) => {
            const t = e.currentTarget.currentTime;
            if (t > 0) lastKnownTimeRef.current = t;
            setCurrentTime(t);
            updateBuffer();
            if (!file.has_thumb && !autoThumbDoneRef.current.has(file.id) && t >= 1.5) {
              autoThumbDoneRef.current.add(file.id);
              saveCurrentFrameAsThumb(true);
            }
          }}
          onLoadedMetadata={(e) => {
            const v = e.currentTarget;
            setDuration(v.duration);
            durationRef.current = v.duration;
            v.playbackRate = speed;
            v.volume = volume;
            v.muted = muted;
            setBuffering(false);
            if (resumeSec !== null && v.duration > 0 && (resumeSec >= v.duration - 15 || resumeSec / v.duration >= 0.96)) {
              setResumeSec(null);
            }
          }}
          onLoadedData={() => {
            if (!file.has_thumb && !autoThumbDoneRef.current.has(file.id) && duration > 0 && duration < 2) {
              autoThumbDoneRef.current.add(file.id);
              saveCurrentFrameAsThumb(true);
            }
          }}
          onProgress={updateBuffer}
          onEnded={() => {
            persistProgress(file.id, 0, durationRef.current, true);
            if (curIdx >= 0 && curIdx + 1 < playlist.length) onSelectFile(playlist[curIdx + 1]);
            else setShowControls(true);
          }}
          className="w-full h-full object-contain cursor-inherit"
          src={streamSrc}
        />

        {buffering && !fatalErr && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <div className="w-12 h-12 rounded-full border-4 border-white/20 border-t-blue-500 animate-spin" />
          </div>
        )}

        {/* Баннер восстановления при сбойном/битом чанке */}
        {fatalErr && (
          <div onClick={(e) => e.stopPropagation()} className="absolute inset-0 z-20 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm">
            <div className="max-w-md w-full bg-zinc-900 border border-zinc-700 rounded-2xl p-5 text-center space-y-4 shadow-2xl text-white">
              <div className="w-11 h-11 rounded-full bg-amber-500/15 border border-amber-500/30 flex items-center justify-center mx-auto text-amber-400">
                <AlertTriangle size={22} />
              </div>
              <div className="space-y-1">
                <div className="font-semibold text-sm">Сбой воспроизведения</div>
                <div className="text-xs text-zinc-400">{fatalErr}</div>
              </div>
              <div className="flex flex-wrap gap-2 justify-center text-xs">
                <button onClick={skipBrokenSection} className="px-3.5 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 font-medium flex items-center gap-1.5">
                  <SkipForward size={14} /> Перешагнуть (+30с)
                </button>
                <button onClick={(e) => { autoRecoverCountRef.current = 0; reconnectStream(e); }} className="px-3.5 py-2 rounded-xl border border-zinc-700 hover:bg-zinc-800 flex items-center gap-1.5">
                  <RefreshCw size={14} /> Повторить
                </button>
                <button onClick={() => setShowDebug(true)} className="px-3 py-2 rounded-xl border border-zinc-700 hover:bg-zinc-800 text-amber-300 flex items-center gap-1">
                  <Bug size={14} /> DBG
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Живая панель отладки стриминга (клавиша D) */}
        {showDebug && (
          <div
            onClick={(e) => e.stopPropagation()}
            className="absolute top-14 left-3 right-3 sm:right-auto z-30 sm:w-[460px] max-h-[64%] overflow-y-auto overflow-x-hidden rounded-xl bg-black/88 border border-zinc-700/90 backdrop-blur-md p-3 font-mono text-[11px] text-zinc-200 shadow-2xl space-y-2 select-text"
          >
            <div className="flex items-center justify-between gap-2 border-b border-zinc-800 pb-1.5">
              <div className="flex items-center gap-1.5 font-semibold text-amber-300 truncate">
                <Bug size={13} className="shrink-0" /> STREAM DEBUG • ч. #{estChunkNow}/{debugData?.totalChunks ?? file.chunks_count ?? '?'}
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button onClick={(e) => reconnectStream(e)} title="Переподключить поток на текущем месте" className="px-1.5 py-0.5 rounded bg-blue-600/30 hover:bg-blue-600/50 text-blue-200 flex items-center gap-1">
                  <RefreshCw size={10} /> Передёрг
                </button>
                <button onClick={() => setShowDebug(false)} className="p-0.5 text-zinc-400 hover:text-white"><X size={13} /></button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 text-[10px] text-zinc-300">
              <div>ready: <b className="text-white">{READY_LABELS[videoStates.ready] || videoStates.ready}</b></div>
              <div>net: <b className="text-white">{NET_LABELS[videoStates.net] || videoStates.net}</b></div>
              <div>L1 RAM: <b className="text-lime-300">{debugData?.l1Cache ? `${debugData.l1Cache.usedMb}/${debugData.l1Cache.maxMb}МБ (hits:${debugData.l1Cache.hits})` : '—'}</b></div>
              <div className="truncate">buf: <b className="text-sky-300">{bufferedRanges.length ? bufferedRanges.slice(0, 3).map((r) => `${formatTime(r.startSec)}-${formatTime(r.endSec)}`).join(', ') : 'пусто'}</b></div>
              {videoStates.err && <div className="col-span-2 text-red-400 break-words">video err: {videoStates.err}</div>}
            </div>

            <div className="space-y-1">
              <div className="text-[10px] uppercase text-zinc-400">Активные запросы ({debugData?.active?.length || 0})</div>
              {debugData?.active?.length ? debugData.active.map((a, i) => (
                <div key={i} className={`flex justify-between px-2 py-0.5 rounded ${a.elapsedMs > 5000 ? 'bg-red-500/20 text-red-200' : 'bg-amber-500/15 text-amber-200'}`}>
                  <span>#{a.chunkIndex} → {a.source} {a.urgent ? '[URG]' : ''}</span>
                  <span>{(a.elapsedMs / 1000).toFixed(1)}с</span>
                </div>
              )) : <div className="text-zinc-500 text-[10px]">нет активных загрузок с облаков</div>}
            </div>

            <div className="space-y-0.5">
              <div className="text-[10px] uppercase text-zinc-400">События сервера (последние 15)</div>
              <div className="max-h-40 overflow-y-auto space-y-0.5 pr-1">
                {debugData?.events?.length ? debugData.events.slice(0, 15).map((ev, i) => (
                  <div key={i} className={`text-[10px] flex gap-1.5 leading-tight ${evColor(ev.kind)}`}>
                    <span className="text-zinc-500 shrink-0">{new Date(ev.ts).toLocaleTimeString('ru-RU')}</span>
                    <span className="font-bold shrink-0">[{ev.kind.toUpperCase()}]</span>
                    {ev.chunk !== undefined && <span className="shrink-0">#{ev.chunk}</span>}
                    <span className="truncate flex-1">{ev.detail}</span>
                    {ev.ms !== undefined && <span className="shrink-0 opacity-80">{ev.ms}мс{ev.mbps ? ` ${ev.mbps}МБ/с` : ''}</span>}
                  </div>
                )) : <div className="text-zinc-500 text-[10px]">ожидание событий...</div>}
              </div>
            </div>

            {browserLog.length > 0 && (
              <div className="space-y-0.5 border-t border-zinc-800 pt-1">
                <div className="text-[10px] uppercase text-zinc-400">Браузер (&lt;video&gt;)</div>
                {browserLog.slice(0, 6).map((line, i) => (
                  <div key={i} className="text-[10px] text-zinc-300 truncate">{line}</div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Кнопка «Продолжить — с XX:XX» */}
        {resumeSec !== null && !fatalErr && (
          <div className="absolute bottom-24 left-1/2 -translate-x-1/2 z-20 flex items-center gap-1.5">
            <button
              onClick={applyResume}
              className="px-4 py-2 rounded-xl bg-zinc-900/90 hover:bg-zinc-800 border border-white/20 text-white text-sm font-medium shadow-2xl backdrop-blur-md flex items-center gap-2 transition hover:scale-[1.03]"
            >
              <Play size={14} className="text-sky-400 fill-sky-400" />
              <span>Продолжить — с {formatTime(resumeSec)}</span>
            </button>
            <button
              onClick={dismissResume}
              title="Начать сначала и сбросить метку"
              className="p-2 rounded-xl bg-zinc-900/85 hover:bg-zinc-800 border border-white/15 text-zinc-300 hover:text-white shadow-xl backdrop-blur-md"
            >
              <RotateCcw size={14} />
            </button>
          </div>
        )}

        <div className={`absolute top-0 left-0 right-0 px-5 pt-4 pb-10 bg-gradient-to-b from-black/85 via-black/40 to-transparent flex items-center justify-between gap-3 text-white text-sm transition-opacity duration-200 ${controlsVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}>
          <div className="flex items-center gap-2.5 min-w-0">
            <FileVideo size={18} className="text-purple-400 shrink-0" />
            <span className="truncate font-medium drop-shadow">{file.name}</span>
            <span className="text-[11px] px-2 py-0.5 rounded bg-blue-500/25 border border-blue-400/30 text-blue-300 font-mono shrink-0">
              Буфер: {formatTime(bufferedEnd)}
            </span>
            {startupMs !== null && (
              <span className="hidden sm:inline text-[11px] px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/30 text-emerald-300 font-mono shrink-0">
                старт {(startupMs / 1000).toFixed(1)}с
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              onClick={(e) => { e.stopPropagation(); setShowDebug((x) => !x); }}
              title="Отладка потока (клавиша D)"
              className={`px-2 py-1.5 rounded-lg text-[11px] font-mono flex items-center gap-1 border ${showDebug ? 'bg-amber-500/25 border-amber-400/50 text-amber-200' : 'bg-white/10 border-transparent hover:bg-white/20 text-zinc-200'}`}
            >
              <Bug size={13} /> DBG
            </button>
            <button
              onClick={() => saveCurrentFrameAsThumb(false)}
              disabled={thumbStatus === 'saving'}
              title="Сохранить текущий кадр как обложку видео"
              className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs flex items-center gap-1.5 disabled:opacity-50"
            >
              {thumbStatus === 'saved' ? <Check size={14} className="text-emerald-400" /> : <Camera size={14} />}
              <span className="hidden sm:inline">{thumbStatus === 'saved' ? 'Сохранено' : 'Кадр на обложку'}</span>
            </button>
            <button onClick={() => { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); onClose(); }} className="p-2 rounded-lg hover:bg-white/15">
              <X size={20} />
            </button>
          </div>
        </div>

        <div className={`absolute bottom-0 left-0 right-0 px-5 pb-4 pt-12 bg-gradient-to-t from-black/90 via-black/55 to-transparent space-y-2.5 text-white transition-opacity duration-200 ${controlsVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}>
          <div
            ref={progressBarRef}
            className="relative h-5 flex items-center cursor-pointer group touch-none"
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId); setIsScrubbing(true);
              const r = getRatio(e.clientX); setHoverRatio(r); if (duration) seekTo(r * duration);
            }}
            onPointerMove={(e) => {
              const r = getRatio(e.clientX); setHoverRatio(r);
              if (isScrubbing && duration) seekTo(r * duration);
            }}
            onPointerUp={(e) => {
              if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
              setIsScrubbing(false);
            }}
            onPointerLeave={() => { if (!isScrubbing) setHoverRatio(null); }}
          >
            {hoverRatio !== null && duration > 0 && (
              <div className="absolute -top-6 -translate-x-1/2 px-1.5 py-0.5 rounded bg-black/85 border border-white/15 text-[11px] font-mono pointer-events-none" style={{ left: `${hoverRatio * 100}%` }}>
                {formatTime(hoverRatio * duration)}
              </div>
            )}
            <div className="relative w-full h-1.5 group-hover:h-2 bg-white/20 rounded-full transition-all overflow-hidden">
              {bufferedRanges.map((br, i) => (
                <div key={i} className="absolute inset-y-0 bg-white/35 rounded-full" style={{ left: `${br.startPct}%`, width: `${br.widthPct}%` }} />
              ))}
              <div className="absolute inset-y-0 left-0 bg-blue-500 rounded-full" style={{ width: `${progressPct}%` }} />
            </div>
            <div className={`absolute w-3.5 h-3.5 -ml-[7px] rounded-full bg-blue-500 shadow ring-2 ring-white/80 pointer-events-none transition-transform ${hoverRatio !== null || isScrubbing ? 'scale-100' : 'scale-0'}`} style={{ left: `${progressPct}%` }} />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex items-center gap-2">
              {curIdx > 0 && <button onClick={() => onSelectFile(playlist[curIdx - 1])} className="p-2 hover:bg-white/15 rounded-lg"><SkipBack size={17} /></button>}
              <button onClick={togglePlay} className="p-2.5 bg-blue-600 hover:bg-blue-500 rounded-lg">{playing ? <Pause size={17} /> : <Play size={17} className="ml-0.5" />}</button>
              {curIdx >= 0 && curIdx + 1 < playlist.length && <button onClick={() => onSelectFile(playlist[curIdx + 1])} className="p-2 hover:bg-white/15 rounded-lg"><SkipForward size={17} /></button>}
              <button onClick={() => seekTo(currentTime - 10)} className="px-2.5 py-1.5 bg-white/10 hover:bg-white/20 rounded-lg">-10с</button>
              <button onClick={() => seekTo(currentTime + 10)} className="px-2.5 py-1.5 bg-white/10 hover:bg-white/20 rounded-lg">+10с</button>
              <span className="font-mono text-zinc-200 ml-1 tabular-nums">{formatTime(currentTime)} / {formatTime(duration)}</span>
            </div>

            <div className="flex items-center gap-3">
              <div className="flex items-center gap-1.5">
                <button onClick={toggleMute} className="p-1.5 hover:bg-white/15 rounded-lg">{muted || volume === 0 ? <VolumeX size={17} /> : <Volume2 size={17} />}</button>
                <input type="range" min={0} max={1} step={0.05} value={muted ? 0 : volume} onChange={(e) => changeVolume(Number(e.target.value))} className="w-20 accent-blue-500 cursor-pointer" />
              </div>
              <select value={speed} onChange={(e) => changeSpeed(Number(e.target.value))} className="bg-zinc-900/90 border border-white/20 rounded-lg px-2 py-1 text-xs text-white">
                {[0.5, 0.75, 1, 1.25, 1.5, 2].map((s) => <option key={s} value={s} className="bg-zinc-900">{s}x</option>)}
              </select>
              <button onClick={async () => { try { if (document.pictureInPictureElement) await document.exitPictureInPicture(); else if (videoRef.current) await videoRef.current.requestPictureInPicture(); } catch {} }} className="p-2 hover:bg-white/15 rounded-lg">
                <PictureInPicture2 size={17} />
              </button>
              <button onClick={toggleFullscreen} className="p-2 hover:bg-white/15 rounded-lg">
                {isFullscreen ? <Minimize size={17} /> : <Maximize size={17} />}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
  Folder, FileVideo, FileText, Image as ImageIcon, FileArchive, Music,
  Search, Upload, Grid, List, ShieldCheck, Share2, Trash2,
  BarChart3, Server, HardDrive, Moon, Sun, Download, Eye,
  Plus, X, ChevronRight, FolderPlus, RotateCcw, LogOut,
  CheckCircle2, AlertTriangle, Copy, Send, Settings, Power, Save,
  Terminal, RefreshCw, Pause, Play, SkipBack, SkipForward,
  Volume2, VolumeX, Repeat, Shuffle, ListMusic, Pencil, FolderOpen,
  Code2, Activity, CopyCheck, Menu, ArrowUpDown, Calendar,
  Tag, FolderInput, Check, ShieldAlert,
} from 'lucide-react';
import {
  formatBytes, formatTime, isVideoFile, isAudioFile, isImageFile,
  isImageBlob, isVideoBlob, captureImageThumbnail, captureVideoThumbnail,
  nodeBadgeStyle, nodeBadgeText, parseTagList,
} from './utils';
import VideoPlayerModal from './components/VideoPlayerModal';
import ImageViewerModal from './components/ImageViewerModal';
import NodeEditModal from './components/NodeEditModal';
import PluginsTab from './components/PluginsTab';
import ReplicateModal from './components/ReplicateModal';
import TaskDock from './components/TaskDock';
import AnalyticsTab from './components/AnalyticsTab';

const formatShortDate = (iso?: string) => {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' }) + ' ' +
    d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
};

const fileExt = (name?: string) => {
  const parts = String(name || '').split('.');
  return parts.length > 1 ? parts.pop()!.toUpperCase().slice(0, 5) : '';
};

const isExternalFileDrag = (e: React.DragEvent) => Array.from(e.dataTransfer?.types || []).includes('Files');
const isInternalNodeDrag = (e: React.DragEvent) => Array.from(e.dataTransfer?.types || []).includes('application/x-vc-ids');

function AudioPlayerBar({
  playlist, currentIndex, token, dark, onSelectIndex, onPrefetchTrack, onClose,
}: {
  playlist: any[]; currentIndex: number; token: string; dark: boolean;
  onSelectIndex: (idx: number) => void; onPrefetchTrack: (fileId: string) => void; onClose: () => void;
}) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(true);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [volume, setVolume] = useState(0.9);
  const [muted, setMuted] = useState(false);
  const [repeat, setRepeat] = useState(false);
  const [shuffle, setShuffle] = useState(false);
  const [showQueue, setShowQueue] = useState(false);
  const prefetchedIdRef = useRef('');
  const track = playlist[currentIndex];

  const getNextIndex = useCallback(() => {
    if (playlist.length <= 1) return 0;
    if (shuffle) {
      let r = Math.floor(Math.random() * playlist.length);
      if (r === currentIndex) r = (currentIndex + 1) % playlist.length;
      return r;
    }
    return (currentIndex + 1) % playlist.length;
  }, [playlist.length, currentIndex, shuffle]);

  useEffect(() => {
    if (!track || playlist.length <= 1) return;
    const next = playlist[getNextIndex()];
    if (!next || next.id === track.id) return;
    const t = setTimeout(() => {
      if (prefetchedIdRef.current !== next.id) { prefetchedIdRef.current = next.id; onPrefetchTrack(next.id); }
    }, 2000);
    return () => clearTimeout(t);
  }, [track, playlist, getNextIndex, onPrefetchTrack]);

  useEffect(() => {
    if (audioRef.current) audioRef.current.volume = muted ? 0 : volume;
  }, [volume, muted]);

  if (!track) return null;

  const updateBuffer = () => {
    const a = audioRef.current;
    if (a?.buffered.length) setBufferedEnd(a.buffered.end(a.buffered.length - 1));
  };

  return (
    <div className={`fixed bottom-0 left-0 right-0 z-50 border-t px-6 py-3 backdrop-blur-xl shadow-2xl ${dark ? 'bg-[#111114]/95 border-zinc-800 text-zinc-100' : 'bg-white/95 border-slate-200 text-slate-900'}`}>
      <audio
        ref={audioRef} autoPlay loop={repeat} src={`/api/files/${track.id}/stream?token=${token}`}
        onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
        onTimeUpdate={(e) => { setCurrentTime(e.currentTarget.currentTime); updateBuffer(); }}
        onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)} onProgress={updateBuffer}
        onEnded={() => { if (!repeat) onSelectIndex(getNextIndex()); }}
      />
      {showQueue && (
        <div className={`absolute bottom-full right-6 mb-2 w-80 max-h-72 overflow-y-auto rounded-xl border p-3 shadow-2xl ${dark ? 'bg-zinc-900 border-zinc-800' : 'bg-white border-slate-200'}`}>
          <div className="text-xs font-semibold text-zinc-400 mb-2 flex justify-between">
            <span>Плейлист ({playlist.length})</span><button onClick={() => setShowQueue(false)}><X size={14} /></button>
          </div>
          <div className="space-y-1">
            {playlist.map((t, i) => (
              <button key={t.id} onClick={() => onSelectIndex(i)} className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs truncate flex items-center gap-2 ${i === currentIndex ? 'bg-blue-600 text-white' : dark ? 'hover:bg-zinc-800' : 'hover:bg-slate-100'}`}>
                <Music size={13} className="shrink-0" /><span className="truncate">{t.name}</span>
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3 w-64 min-w-0">
          <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-pink-500 to-purple-600 flex items-center justify-center text-white shrink-0"><Music size={18} /></div>
          <div className="min-w-0"><div className="text-sm font-medium truncate">{track.name}</div><div className="text-[11px] text-zinc-400 font-mono">Буфер: {formatTime(bufferedEnd)}</div></div>
        </div>
        <div className="flex-1 max-w-xl flex flex-col items-center gap-1.5">
          <div className="flex items-center gap-3">
            <button onClick={() => setShuffle(!shuffle)} className={`p-1.5 rounded ${shuffle ? 'text-blue-500' : 'text-zinc-400 hover:text-white'}`}><Shuffle size={15} /></button>
            <button onClick={() => onSelectIndex((currentIndex - 1 + playlist.length) % playlist.length)} className="p-1.5 hover:text-blue-400"><SkipBack size={18} /></button>
            <button onClick={() => { const a = audioRef.current; if (!a) return; if (a.paused) { a.play(); setPlaying(true); } else { a.pause(); setPlaying(false); } }} className="w-9 h-9 rounded-full bg-blue-600 hover:bg-blue-700 text-white flex items-center justify-center">
              {playing ? <Pause size={16} /> : <Play size={16} className="ml-0.5" />}
            </button>
            <button onClick={() => onSelectIndex(getNextIndex())} className="p-1.5 hover:text-blue-400"><SkipForward size={18} /></button>
            <button onClick={() => setRepeat(!repeat)} className={`p-1.5 rounded ${repeat ? 'text-blue-500' : 'text-zinc-400 hover:text-white'}`}><Repeat size={15} /></button>
          </div>
          <div className="w-full flex items-center gap-2 text-[11px] font-mono text-zinc-400">
            <span>{formatTime(currentTime)}</span>
            <div className="flex-1 relative h-1.5 bg-zinc-700/40 rounded-full cursor-pointer" onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              if (audioRef.current && duration) audioRef.current.currentTime = ((e.clientX - r.left) / r.width) * duration;
            }}>
              <div className="absolute inset-y-0 left-0 bg-zinc-500/50 rounded-full" style={{ width: `${duration ? Math.min(100, (bufferedEnd / duration) * 100) : 0}%` }} />
              <div className="absolute inset-y-0 left-0 bg-blue-500 rounded-full" style={{ width: `${duration ? (currentTime / duration) * 100 : 0}%` }} />
            </div>
            <span>{formatTime(duration)}</span>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <button onClick={() => setMuted(!muted)}>{muted || volume === 0 ? <VolumeX size={17} /> : <Volume2 size={17} />}</button>
          <input type="range" min={0} max={1} step={0.05} value={muted ? 0 : volume} onChange={(e) => { setVolume(Number(e.target.value)); setMuted(false); }} className="w-20 accent-blue-500" />
          <button onClick={() => setShowQueue(!showQueue)} className={`p-1.5 rounded-lg ${showQueue ? 'text-blue-500' : 'text-zinc-400'}`}><ListMusic size={18} /></button>
          <button onClick={onClose} className="p-1.5 text-zinc-400 hover:text-red-400"><X size={18} /></button>
        </div>
      </div>
    </div>
  );
}

export default function App() {
  const [token, setToken] = useState<string | null>(() => localStorage.getItem('vc_token'));
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [authError, setAuthError] = useState('');

  const [dark, setDark] = useState(true);
  const [mobileNav, setMobileNav] = useState(false);
  const [tab, setTab] = useState<'files' | 'analytics' | 'nodes' | 'plugins' | 'logs' | 'settings' | 'trash'>('files');
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [search, setSearch] = useState('');
  const [sortBy, setSortBy] = useState<'newest' | 'oldest' | 'largest' | 'name'>('newest');
  const [serviceFilter, setServiceFilter] = useState<string>('ALL');
  const [activeTagsFilter, setActiveTagsFilter] = useState<string[]>([]);
  const [allTags, setAllTags] = useState<Array<{ tag: string; count: number }>>([]);
  const [policy, setPolicy] = useState<string>(() => {
    const saved = localStorage.getItem('vc_policy') || 'raid1';
    return saved === 'balanced' ? 'raid1' : saved;
  });

  const [files, setFiles] = useState<any[]>([]);
  const [pendingUploads, setPendingUploads] = useState<any[]>([]);
  const [breadcrumbs, setBreadcrumbs] = useState<{ id: string | null; name: string }[]>([{ id: null, name: 'Мой диск' }]);
  const [selectedFile, setSelectedFile] = useState<any>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [previewFile, setPreviewFile] = useState<any>(null);
  const [thumbVersion, setThumbVersion] = useState<Record<string, number>>({});
  const [audioPlaylist, setAudioPlaylist] = useState<any[]>([]);
  const [audioIndex, setAudioIndex] = useState<number | null>(null);
  const [shareFile, setShareFile] = useState<any>(null);
  const [shareResult, setShareResult] = useState('');

  const [metaName, setMetaName] = useState('');
  const [metaDesc, setMetaDesc] = useState('');
  const [metaTags, setMetaTags] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState('');
  const [metaSaving, setMetaSaving] = useState(false);
  const [metaSaved, setMetaSaved] = useState(false);
  const metaNameRef = useRef<HTMLInputElement>(null);

  const [isDraggingExternal, setIsDraggingExternal] = useState(false);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const [dropTargetRoot, setDropTargetRoot] = useState(false);
  const [moveModal, setMoveModal] = useState<{ ids: string[]; folders: any[]; targetId: string | null; loading: boolean } | null>(null);
  const [bulkTagModal, setBulkTagModal] = useState<{ ids: string[]; addText: string; removeText: string } | null>(null);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; file: any } | null>(null);
  const dragHoverTimerRef = useRef<number | null>(null);
  const warmedIdsRef = useRef<Set<string>>(new Set());

  const [replicateFile, setReplicateFile] = useState<any>(null);
  const [replicationJobs, setReplicationJobs] = useState<any[]>([]);
  const prevRepDoneRef = useRef<Set<string>>(new Set());

  const [nodes, setNodes] = useState<any[]>([]);
  const [plugins, setPlugins] = useState<any[]>([]);
  const [editingNode, setEditingNode] = useState<any>(null);
  const [nodeTestMsg, setNodeTestMsg] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [testingNodeId, setTestingNodeId] = useState<string | null>(null);
  const [nodeFilesModal, setNodeFilesModal] = useState<{ node: any; files: any[]; loading: boolean } | null>(null);
  const [healBusy, setHealBusy] = useState(false);
  const [healMsg, setHealMsg] = useState<string | null>(null);

  const [activePluginModal, setActivePluginModal] = useState<any>(null);
  const [pluginNodeName, setPluginNodeName] = useState('');
  const [pluginNodeValues, setPluginNodeValues] = useState<Record<string, any>>({});
  const [pluginNodeSkipTest, setPluginNodeSkipTest] = useState(false);
  const [pluginNodeBusy, setPluginNodeBusy] = useState(false);

  const [analytics, setAnalytics] = useState<any>(null);
  const [settings, setSettings] = useState<any>(null);
  const [settingsSaved, setSettingsSaved] = useState(false);

  const [logs, setLogs] = useState<any[]>([]);
  const [logLevel, setLogLevel] = useState('ALL');
  const [logCat, setLogCat] = useState('ALL');
  const [logQuery, setLogQuery] = useState('');
  const [logLive, setLogLive] = useState(true);

  const [uploadState, setUploadState] = useState<{ name: string; pct: number; doneChunks: number; totalChunks: number; statusText: string; paused: boolean } | null>(null);
  const uploadCtrl = useRef({ paused: false, cancelled: false });
  const [downloadState, setDownloadState] = useState<{ name: string; pct: number; doneChunks: number; totalChunks: number } | null>(null);

  const [showTgModal, setShowTgModal] = useState(false);
  const [tgMode, setTgMode] = useState<'bot_api' | 'mtproto_bot' | 'mtproto_user'>('mtproto_user');
  const [tgForm, setTgForm] = useState({ name: '', chatId: 'me', token: '', phone: '', apiId: '', apiHash: '' });
  const [tgAuthStep, setTgAuthStep] = useState<'form' | 'need_code' | 'need_password'>('form');
  const [tgAuthId, setTgAuthId] = useState('');
  const [tgAuthCode, setTgAuthCode] = useState('');
  const [tgAuth2fa, setTgAuth2fa] = useState('');
  const [tgBusy, setTgBusy] = useState(false);
  const [nodeError, setNodeError] = useState('');

  const fileInputRef = useRef<HTMLInputElement>(null);
  const repairInputRef = useRef<HTMLInputElement>(null);
  const repairTargetIdRef = useRef<string | null>(null);

  const currentParentId = breadcrumbs[breadcrumbs.length - 1].id;
  const videoFilesInFolder = useMemo(() => files.filter(isVideoFile), [files]);
  const imageFilesInFolder = useMemo(() => files.filter(isImageFile), [files]);
  const enabledPlugins = useMemo(() => plugins.filter((p) => p.is_enabled), [plugins]);
  const logCategories = useMemo(
    () => Array.from(new Set(['ALL', 'UPLOAD', 'STREAM', 'VFS', 'TG', ...plugins.map((p) => p.badge), 'PLUGIN', 'NODES', 'AUTH', 'SETTINGS'])),
    [plugins]
  );

  useEffect(() => {
    if (!selectedFile) return;
    setMetaName(selectedFile.name || '');
    setMetaDesc(selectedFile.description || '');
    setMetaTags(Array.isArray(selectedFile.tags) ? selectedFile.tags : []);
    setTagDraft('');
    setMetaSaved(false);
  }, [selectedFile?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const visibleFiles = useMemo(() => {
    let list = [...files];
    if (serviceFilter !== 'ALL') {
      list = list.filter((f) => {
        if (f.type === 'folder') return true;
        if (serviceFilter === 'tg') return Boolean(f.has_tg);
        return (f.plugin_badges || []).some((b: any) => b.slug === serviceFilter);
      });
    }
    list.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
      if (sortBy === 'name') return String(a.name).localeCompare(String(b.name), 'ru');
      if (sortBy === 'largest') return Number(b.size_bytes || 0) - Number(a.size_bytes || 0);
      const ta = new Date(a.created_at || 0).getTime();
      const tb = new Date(b.created_at || 0).getTime();
      return sortBy === 'oldest' ? ta - tb : tb - ta;
    });
    return list;
  }, [files, serviceFilter, sortBy]);

  const folderSummary = useMemo(() => {
    const onlyFiles = visibleFiles.filter((f) => f.type === 'file');
    const bytes = onlyFiles.reduce((s, f) => s + Number(f.size_bytes || 0), 0);
    return { count: onlyFiles.length, bytes };
  }, [visibleFiles]);

  const api = useCallback(async (path: string, opts: RequestInit = {}) => {
    const res = await fetch(path, {
      ...opts,
      headers: { ...(opts.headers || {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    });
    if (res.status === 401) {
      localStorage.removeItem('vc_token'); setToken(null);
      throw new Error('Session expired');
    }
    const text = await res.text();
    let data: any = {};
    try { data = text ? JSON.parse(text) : {}; } catch {
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 120)}`);
    }
    if (!res.ok) throw new Error(data.error || data.message || `HTTP ${res.status}`);
    return data;
  }, [token]);

  const loadTags = useCallback(async () => {
    if (!token) return;
    try { setAllTags(await api('/api/tags')); } catch {}
  }, [token, api]);

  const loadPlugins = useCallback(async () => { if (token) setPlugins(await api('/api/plugins')); }, [token, api]);
  const loadNodes = useCallback(async () => { if (token) setNodes(await api('/api/nodes')); }, [token, api]);
  const loadAnalytics = useCallback(async () => { if (token) setAnalytics(await api('/api/analytics')); }, [token, api]);
  const loadSettings = useCallback(async () => {
    if (!token) return;
    const s = await api('/api/settings');
    const cleanPol = s.default_policy === 'balanced' ? 'raid1' : (s.default_policy || 'raid1');
    setSettings({ ...s, default_policy: cleanPol });
    setPolicy(cleanPol);
    localStorage.setItem('vc_policy', cleanPol);
  }, [token, api]);

  const loadFiles = useCallback(async () => {
    if (!token) return;
    const qs = new URLSearchParams();
    if (tab === 'trash') qs.set('trash', 'true');
    else {
      if (search.trim()) qs.set('search', search.trim());
      if (activeTagsFilter.length) qs.set('tags', activeTagsFilter.join(','));
      if (!search.trim() && !activeTagsFilter.length && currentParentId) qs.set('parentId', currentParentId);
    }
    const [fList, pList] = await Promise.all([
      api(`/api/files?${qs.toString()}`),
      tab === 'files' ? api('/api/uploads/pending') : Promise.resolve([]),
    ]);
    setFiles(fList);
    setPendingUploads(pList);
    if (tab === 'files') loadTags();
  }, [token, tab, search, activeTagsFilter, currentParentId, api, loadTags]);

  const loadLogs = useCallback(async () => {
    if (!token) return;
    const qs = new URLSearchParams({ level: logLevel, category: logCat, limit: '200' });
    if (logQuery) qs.set('q', logQuery);
    setLogs(await api(`/api/logs?${qs.toString()}`));
  }, [token, logLevel, logCat, logQuery, api]);

  const loadReplications = useCallback(async () => {
    if (!token) return;
    try {
      const list = await api('/api/replications');
      setReplicationJobs(list);
      let refresh = false;
      for (const j of list) {
        if (j.status === 'done' && !prevRepDoneRef.current.has(j.id)) {
          prevRepDoneRef.current.add(j.id);
          refresh = true;
        }
      }
      if (refresh) loadFiles();
    } catch {}
  }, [token, api, loadFiles]);

  useEffect(() => { if (token) { loadSettings(); loadPlugins(); loadReplications(); } }, [token, loadSettings, loadPlugins, loadReplications]);
  useEffect(() => {
    if (!token) return;
    if (tab === 'files' || tab === 'trash') loadFiles();
    if (tab === 'nodes') { loadNodes(); loadPlugins(); }
    if (tab === 'plugins') loadPlugins();
    if (tab === 'analytics') loadAnalytics();
    if (tab === 'settings') { loadSettings(); loadPlugins(); }
    if (tab === 'logs') loadLogs();
  }, [token, tab, loadFiles, loadNodes, loadPlugins, loadAnalytics, loadSettings, loadLogs]);

  useEffect(() => {
    if (!token || tab !== 'logs' || !logLive) return;
    const t = setInterval(loadLogs, 2500);
    return () => clearInterval(t);
  }, [token, tab, logLive, loadLogs]);

  const hasRunningRep = replicationJobs.some((j) => j.status === 'running');
  useEffect(() => {
    if (!token || !hasRunningRep) return;
    const t = setInterval(loadReplications, 1200);
    return () => clearInterval(t);
  }, [token, hasRunningRep, loadReplications]);

  useEffect(() => {
    if (!selectedFile) return;
    const updated = files.find((f) => f.id === selectedFile.id);
    if (updated) setSelectedFile(updated);
  }, [files]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [contextMenu]);

  const deleteFile = useCallback(async (id: string, hard = false) => {
    if (hard && !confirm('Удалить окончательно из всех подключенных облаков?')) return;
    await api(`/api/files/${id}?hard=${hard}`, { method: 'DELETE' });
    setSelectedFile((cur: any) => (cur?.id === id ? null : cur));
    setSelectedIds((prev) => prev.filter((x) => x !== id));
    loadFiles();
    if (nodeFilesModal) openNodeFiles(nodeFilesModal.node);
  }, [api, loadFiles, nodeFilesModal]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (tab !== 'files' || previewFile || moveModal || bulkTagModal || editingNode || replicateFile || shareFile) return;
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key === 'F2' && selectedFile) {
        e.preventDefault();
        metaNameRef.current?.focus();
        metaNameRef.current?.select();
      } else if (e.key === 'Delete' && (selectedIds.length > 0 || selectedFile)) {
        e.preventDefault();
        const ids = selectedIds.length > 0 ? selectedIds : [selectedFile.id];
        if (ids.length === 1) deleteFile(ids[0], false);
        else if (confirm(`Переместить в корзину (${ids.length} об.)?`)) {
          Promise.all(ids.map((id) => api(`/api/files/${id}?hard=false`, { method: 'DELETE' }))).then(() => {
            setSelectedIds([]); setSelectedFile(null); loadFiles();
          });
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        setSelectedIds(visibleFiles.map((f) => f.id));
      } else if (e.key === 'Escape') {
        setSelectedIds([]);
        setContextMenu(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [tab, previewFile, moveModal, bulkTagModal, editingNode, replicateFile, shareFile, selectedFile, selectedIds, visibleFiles, deleteFile, api, loadFiles]);

  const changePolicy = async (next: string) => {
    setPolicy(next); localStorage.setItem('vc_policy', next);
    if (settings) setSettings({ ...settings, default_policy: next });
    try { await api('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ default_policy: next }) }); } catch {}
  };

  const openFile = (f: any, pool?: any[]) => {
    if (f.type === 'folder') {
      setBreadcrumbs([...breadcrumbs, { id: f.id, name: f.name }]);
      setSelectedFile(null); setSelectedIds([]); setSearch(''); setActiveTagsFilter([]);
      return;
    }
    if (isAudioFile(f)) {
      const tracks = (pool || visibleFiles).filter(isAudioFile);
      const idx = tracks.findIndex((t) => t.id === f.id);
      setAudioPlaylist(tracks.length ? tracks : [f]); setAudioIndex(idx >= 0 ? idx : 0); return;
    }
    setPreviewFile(f);
  };

  const handleCardClick = (e: React.MouseEvent, f: any) => {
    if (e.ctrlKey || e.metaKey) {
      e.stopPropagation();
      setSelectedIds((prev) => prev.includes(f.id) ? prev.filter((x) => x !== f.id) : [...prev, f.id]);
      setSelectedFile(f);
    } else {
      setSelectedIds([f.id]);
      setSelectedFile(f);
    }
  };

  const handleThumbSaved = useCallback((fileId: string, durationSec?: number) => {
    setThumbVersion((prev) => ({ ...prev, [fileId]: Date.now() }));
    setFiles((prev) => prev.map((x) => (x.id === fileId ? { ...x, has_thumb: true, duration_sec: durationSec ?? x.duration_sec } : x)));
    setSelectedFile((cur: any) => (cur?.id === fileId ? { ...cur, has_thumb: true, duration_sec: durationSec ?? cur.duration_sec } : cur));
  }, []);

  const handleProgressSaved = useCallback((fileId: string, sec: number) => {
    setFiles((prev) => prev.map((x) => (x.id === fileId ? { ...x, watch_position_sec: sec } : x)));
    setSelectedFile((cur: any) => (cur?.id === fileId ? { ...cur, watch_position_sec: sec } : cur));
  }, []);

  const thumbUrl = (f: any) => {
    if (!f?.has_thumb || !token) return '';
    const v = thumbVersion[f.id] || 0;
    return `/api/files/${f.id}/thumbnail?token=${token}${v ? `&v=${v}` : ''}`;
  };

  const handleVideoHover = (f: any) => {
    if (!isVideoFile(f) || warmedIdsRef.current.has(f.id)) return;
    if (dragHoverTimerRef.current) window.clearTimeout(dragHoverTimerRef.current);
    dragHoverTimerRef.current = window.setTimeout(() => {
      warmedIdsRef.current.add(f.id);
      api(`/api/files/${f.id}/warmup`, { method: 'POST' }).catch(() => {});
    }, 250);
  };

  const cancelVideoHover = () => {
    if (dragHoverTimerRef.current) { window.clearTimeout(dragHoverTimerRef.current); dragHoverTimerRef.current = null; }
  };

  const prefetchFile = useCallback(async (fileId: string) => {
    try { await api(`/api/files/${fileId}/prefetch`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fromChunk: 0 }) }); } catch {}
  }, [api]);

  const moveNodes = async (ids: string[], targetParentId: string | null) => {
    const clean = ids.filter((id) => id && id !== targetParentId);
    if (!clean.length) return;
    try {
      await api('/api/nodes/move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: clean, targetParentId }),
      });
      setSelectedIds([]);
      setSelectedFile(null);
      setMoveModal(null);
      loadFiles();
    } catch (e: any) {
      alert(e.message);
    }
  };

  const openMoveModal = async (ids: string[]) => {
    setMoveModal({ ids, folders: [], targetId: null, loading: true });
    try {
      const folders = await api('/api/folders/tree');
      setMoveModal({ ids, folders, targetId: null, loading: false });
    } catch (e: any) {
      setMoveModal(null);
      alert(e.message);
    }
  };

  const saveMetadata = async () => {
    if (!selectedFile) return;
    setMetaSaving(true); setMetaSaved(false);
    try {
      const finalTags = tagDraft.trim() ? parseTagList([...metaTags, tagDraft].join(',')) : metaTags;
      const updated = await api(`/api/nodes/${selectedFile.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: metaName, description: metaDesc, tags: finalTags }),
      });
      setMetaTags(updated.tags || []);
      setTagDraft('');
      setMetaSaved(true);
      setFiles((prev) => prev.map((x) => (x.id === updated.id ? { ...x, name: updated.name, description: updated.description, tags: updated.tags } : x)));
      setSelectedFile((cur: any) => (cur?.id === updated.id ? { ...cur, name: updated.name, description: updated.description, tags: updated.tags } : cur));
      loadTags();
      window.setTimeout(() => setMetaSaved(false), 1800);
    } catch (e: any) {
      alert(e.message);
    } finally {
      setMetaSaving(false);
    }
  };

  const addTagFromDraft = () => {
    const next = parseTagList([...metaTags, tagDraft].join(','));
    setMetaTags(next);
    setTagDraft('');
  };

  const toggleTagFilter = (t: string) => {
    setActiveTagsFilter((prev) => prev.includes(t) ? prev.filter((x) => x !== t) : [...prev, t]);
  };

  const triggerDownload = (url: string, name: string) => {
    const a = document.createElement('a'); a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
  };

  const startDownload = async (file: any) => {
    if (settings?.download_mode === 'stream') { triggerDownload(`/api/files/${file.id}/stream?download=1&token=${token}`, file.name); return; }
    try {
      setDownloadState({ name: file.name, pct: 0, doneChunks: 0, totalChunks: file.chunks_count || 1 });
      const { jobId } = await api(`/api/files/${file.id}/prepare-download`, { method: 'POST' });
      while (true) {
        const st = await api(`/api/downloads/${jobId}/status`);
        setDownloadState({ name: file.name, pct: st.pct, doneChunks: st.doneChunks, totalChunks: st.totalChunks });
        if (st.status === 'ready') { setDownloadState(null); triggerDownload(`/api/downloads/${jobId}/file?token=${token}`, file.name); break; }
        if (st.status === 'error') throw new Error(st.error || 'Ошибка сборки');
        await new Promise((r) => setTimeout(r, 700));
      }
    } catch (err: any) { setDownloadState(null); alert(`Ошибка скачивания: ${err.message}`); }
  };

  const handleAuth = async (e: React.FormEvent) => {
    e.preventDefault(); setAuthError('');
    try {
      const res = await fetch(`/api/auth/${authMode}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      localStorage.setItem('vc_token', data.token); setToken(data.token);
    } catch (err: any) { setAuthError(err.message); }
  };

  const uploadFile = async (file: File, targetParentOverride?: string | null, repairFileId?: string) => {
    uploadCtrl.current = { paused: false, cancelled: false };
    const targetParent = targetParentOverride !== undefined ? targetParentOverride : currentParentId;

    const thumbPromise = !repairFileId && isImageBlob(file)
      ? captureImageThumbnail(file)
      : !repairFileId && isVideoBlob(file)
        ? captureVideoThumbnail(file)
        : Promise.resolve(null);

    try {
      setUploadState({ name: file.name, pct: 0, doneChunks: 0, totalChunks: 1, statusText: repairFileId ? 'Проверка чанков...' : 'Инициализация...', paused: false });
      const init = await api('/api/uploads/init', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: file.name,
          mimeType: file.type || 'application/octet-stream',
          sizeBytes: file.size,
          parentId: targetParent,
          policy,
          repairFileId,
        }),
      });
      const doneSet = new Set<number>(init.uploadedIndices || []);
      const missing: number[] = [];
      for (let i = 0; i < init.totalChunks; i++) if (!doneSet.has(i)) missing.push(i);
      let completed = doneSet.size;
      const labelBase = init.repairMode
        ? `Починка чанков (${missing.length} ост.)...`
        : init.resumed
          ? `Возобновление (${completed}/${init.totalChunks})...`
          : 'Загрузка и шифрование...';
      const update = (statusText: string) => setUploadState({ name: file.name, pct: Math.round((completed / init.totalChunks) * 100), doneChunks: completed, totalChunks: init.totalChunks, statusText, paused: uploadCtrl.current.paused });
      update(labelBase);
      const conc = Math.max(1, Math.min(8, settings?.client_concurrency || 3));
      let cursor = 0;
      const worker = async () => {
        while (cursor < missing.length) {
          if (uploadCtrl.current.cancelled) return;
          while (uploadCtrl.current.paused) { update('На паузе'); await new Promise((r) => setTimeout(r, 400)); if (uploadCtrl.current.cancelled) return; }
          const idx = missing[cursor++];
          const blob = file.slice(idx * init.chunkSizeBytes, Math.min(file.size, (idx + 1) * init.chunkSizeBytes));
          let sent = false;
          for (let attempt = 1; attempt <= 10; attempt++) {
            if (uploadCtrl.current.cancelled) return;
            while (!navigator.onLine) { update('Нет интернета — жду сеть...'); await new Promise((r) => setTimeout(r, 1500)); }
            try {
              const form = new FormData(); form.append('file', blob, `chunk_${idx}.bin`);
              await api(`/api/uploads/${init.uploadId}/chunk/${idx}`, { method: 'POST', body: form });
              sent = true; break;
            } catch (err: any) {
              if (attempt === 10) throw err;
              update(`Сбой чанка #${idx}, повтор (${attempt}/10)...`);
              await new Promise((r) => setTimeout(r, Math.min(15000, attempt * 2000)));
            }
          }
          if (sent) { completed++; update(init.repairMode ? 'Починка и шифрование...' : 'Загрузка и шифрование...'); }
        }
      };
      await Promise.all(Array.from({ length: Math.min(conc, missing.length || 1) }, () => worker()));
      if (uploadCtrl.current.cancelled) { setUploadState(null); loadFiles(); return; }
      update('Фиксация в облаке...');
      await api(`/api/uploads/${init.uploadId}/complete`, { method: 'POST' });

      if (!init.hasThumb) {
        const thumb = await thumbPromise;
        if (thumb) {
          api(`/api/files/${init.uploadId}/thumbnail`, {
            method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(thumb),
          }).then(() => handleThumbSaved(init.uploadId, thumb.durationSec)).catch(() => {});
        }
      }

      setUploadState(null);
      loadFiles();
    } catch (err: any) {
      setUploadState(null);
      alert(`Ошибка загрузки: ${err.message}\nПеретащите файл ещё раз — загрузка продолжится с того же места!`);
      loadFiles();
    }
  };

  const uploadBatch = async (fileList: FileList | File[], targetParentOverride?: string | null) => {
    const arr = Array.from(fileList);
    for (const f of arr) await uploadFile(f, targetParentOverride);
  };

  const openNodeFiles = async (node: any) => {
    setNodeFilesModal({ node, files: [], loading: true });
    try { setNodeFilesModal({ node, files: await api(`/api/nodes/${node.provider}/${node.id}/files`), loading: false }); }
    catch (err: any) { setNodeFilesModal(null); alert(err.message); }
  };

  const testNodeHealth = async (n: any) => {
    setTestingNodeId(n.id);
    try {
      const r = await api(`/api/nodes/${n.provider}/${n.id}/test`, { method: 'POST' });
      setNodeTestMsg((p) => ({ ...p, [n.id]: { ok: true, text: `OK (${r.durationMs} мс)` } }));
    } catch (e: any) {
      setNodeTestMsg((p) => ({ ...p, [n.id]: { ok: false, text: e.message } }));
    } finally { setTestingNodeId(null); }
  };

  const runManualHeal = async () => {
    setHealBusy(true); setHealMsg(null);
    try {
      const r = await api('/api/rebalance/run', { method: 'POST' });
      setHealMsg(`Проверено: ${r.examined}, восстановлено: ${r.healed}, пропущено: ${r.failed}`);
      if (r.healed > 0) loadNodes();
    } catch (e: any) {
      setHealMsg(`Ошибка: ${e.message}`);
    } finally {
      setHealBusy(false);
    }
  };

  const openConnectPluginNode = (p: any) => {
    setNodeError(''); setPluginNodeName(`${p.name}-01`); setPluginNodeSkipTest(false);
    const defaults: Record<string, any> = {};
    for (const f of p.fields_json || []) defaults[f.key] = f.default !== undefined ? f.default : '';
    setPluginNodeValues(defaults); setActivePluginModal(p);
  };

  const submitPluginNode = async (e: React.FormEvent) => {
    e.preventDefault(); if (!activePluginModal) return;
    setNodeError(''); setPluginNodeBusy(true);
    try {
      await api(`/api/plugins/${activePluginModal.id}/nodes`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: pluginNodeName, config: pluginNodeValues, skipTest: pluginNodeSkipTest }),
      });
      setActivePluginModal(null); loadNodes(); loadPlugins();
    } catch (err: any) { setNodeError(err.message); } finally { setPluginNodeBusy(false); }
  };

  const getIcon = (f: any, size = 22) => {
    if (f.type === 'folder') return <Folder size={size} className="text-blue-400 fill-blue-500/20" />;
    if (isVideoFile(f)) return <FileVideo size={size} className="text-purple-400" />;
    if (isAudioFile(f)) return <Music size={size} className="text-pink-400" />;
    if (isImageFile(f)) return <ImageIcon size={size} className="text-emerald-400" />;
    if (f.mime_type?.includes('zip') || f.mime_type?.includes('tar') || f.mime_type?.includes('rar')) return <FileArchive size={size} className="text-amber-400" />;
    return <FileText size={size} className="text-sky-400" />;
  };

  const getIconBg = (f: any) => {
    if (f.type === 'folder') return 'bg-blue-500/10 border-blue-500/20';
    if (isVideoFile(f)) return 'bg-purple-500/10 border-purple-500/20';
    if (isAudioFile(f)) return 'bg-pink-500/10 border-pink-500/20';
    if (isImageFile(f)) return 'bg-emerald-500/10 border-emerald-500/20';
    return 'bg-sky-500/10 border-sky-500/20';
  };

  const getCardSlotGrad = (f: any) => {
    if (f.type === 'folder') return 'from-blue-600/15 via-indigo-950/30 to-zinc-950/90 border-blue-500/20';
    if (isVideoFile(f)) return 'from-purple-600/15 via-zinc-900/60 to-zinc-950/90 border-purple-500/20';
    if (isAudioFile(f)) return 'from-pink-600/15 via-zinc-900/60 to-zinc-950/90 border-pink-500/20';
    if (isImageFile(f)) return 'from-emerald-600/15 via-zinc-900/60 to-zinc-950/90 border-emerald-500/20';
    return 'from-sky-600/10 via-zinc-900/60 to-zinc-950/90 border-zinc-800/70';
  };

  const renderMirrorBadges = (f: any) => {
    const total = Number(f.chunks_count || 0);
    const tgCnt = Number(f.tg_chunks || 0);
    const tgPartial = total > 0 && tgCnt > 0 && tgCnt < total;
    return (
      <>
        {f.has_tg && (
          <span
            title={tgPartial ? `Telegram: ${tgCnt} из ${total} чанков` : 'Telegram: 100%'}
            className={`text-[10px] px-1.5 py-0.5 rounded font-semibold ${
              tgPartial ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40' : 'bg-sky-500/15 text-sky-400'
            }`}
          >
            {tgPartial ? `TG ${tgCnt}/${total}` : 'TG'}
          </span>
        )}
        {(f.plugin_badges || []).map((pb: any) => {
          const cnt = Number(pb.chunks ?? total);
          const partial = total > 0 && cnt > 0 && cnt < total;
          return (
            <span
              key={pb.slug}
              title={partial ? `${pb.badge}: ${cnt} из ${total} чанков` : `${pb.badge}: 100%`}
              className={`text-[10px] px-1.5 py-0.5 rounded font-semibold ${
                partial ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40' : 'text-white'
              }`}
              style={!partial ? { backgroundColor: pb.color || '#8b5cf6' } : undefined}
            >
              {partial ? `${pb.badge} ${cnt}/${total}` : pb.badge}
            </span>
          );
        })}
        {Number(f.single_chunks || 0) > 0 && (
          <span
            title={`${f.single_chunks} чанков без резерва (только 1 копия)`}
            className="text-[10px] px-1.5 py-0.5 rounded bg-red-500/15 border border-red-500/30 text-red-400 font-medium inline-flex items-center gap-0.5"
          >
            <ShieldAlert size={10} /> {f.single_chunks}
          </span>
        )}
      </>
    );
  };

  const startInternalDrag = (e: React.DragEvent, f: any) => {
    const ids = selectedIds.includes(f.id) ? selectedIds : [f.id];
    e.dataTransfer.setData('application/x-vc-ids', JSON.stringify(ids));
    e.dataTransfer.effectAllowed = 'move';
  };

  const onFolderDragOver = (e: React.DragEvent, folderId: string) => {
    if (isInternalNodeDrag(e) || isExternalFileDrag(e)) {
      e.preventDefault();
      e.stopPropagation();
      setIsDraggingExternal(false);
      setDropTargetId(folderId);
    }
  };

  const onFolderDrop = async (e: React.DragEvent, folderId: string) => {
    e.preventDefault();
    e.stopPropagation();
    setDropTargetId(null);
    setIsDraggingExternal(false);

    if (isInternalNodeDrag(e)) {
      try {
        const ids = JSON.parse(e.dataTransfer.getData('application/x-vc-ids') || '[]');
        await moveNodes(ids, folderId);
      } catch {}
    } else if (e.dataTransfer.files?.length) {
      await uploadBatch(e.dataTransfer.files, folderId);
    }
  };

  const onBreadcrumbDrop = async (e: React.DragEvent, targetId: string | null) => {
    e.preventDefault();
    e.stopPropagation();
    setDropTargetRoot(false);
    setDropTargetId(null);
    if (isInternalNodeDrag(e)) {
      try {
        const ids = JSON.parse(e.dataTransfer.getData('application/x-vc-ids') || '[]');
        await moveNodes(ids, targetId);
      } catch {}
    }
  };

  if (!token) {
    return (
      <div className="min-h-screen bg-[#09090B] text-zinc-100 flex items-center justify-center p-4">
        <form onSubmit={handleAuth} className="w-full max-w-sm bg-[#111114] border border-zinc-800 rounded-2xl p-6 space-y-4 shadow-2xl">
          <div className="flex items-center gap-2.5 mb-2">
            <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-blue-600 to-indigo-600 flex items-center justify-center font-bold text-white">V</div>
            <div><h1 className="font-bold text-lg">VaultCloud</h1><p className="text-xs text-zinc-400">Modular Hybrid Cloud Storage</p></div>
          </div>
          {authError && <div className="text-xs text-red-400 bg-red-500/10 p-2.5 rounded-lg">{authError}</div>}
          <input type="email" required placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-900 border border-zinc-800 text-sm outline-none focus:border-blue-500" />
          <input type="password" required placeholder="Пароль" value={password} onChange={(e) => setPassword(e.target.value)} className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-900 border border-zinc-800 text-sm outline-none focus:border-blue-500" />
          <button type="submit" className="w-full py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 font-medium text-sm">{authMode === 'login' ? 'Войти' : 'Создать аккаунт'}</button>
          <button type="button" onClick={() => setAuthMode(authMode === 'login' ? 'register' : 'login')} className="w-full text-xs text-zinc-400 hover:text-white">{authMode === 'login' ? 'Нет аккаунта? Зарегистрироваться' : 'Уже есть аккаунт? Войти'}</button>
        </form>
      </div>
    );
  }

  const navItems = [
    { id: 'files', label: 'Мой диск', icon: HardDrive },
    { id: 'analytics', label: 'Аналитика', icon: BarChart3 },
    { id: 'nodes', label: 'Ноды и облака', icon: Server },
    { id: 'plugins', label: 'Сервисы', icon: Code2 },
    { id: 'logs', label: 'Логи работы', icon: Terminal },
    { id: 'settings', label: 'Настройки', icon: Settings },
    { id: 'trash', label: 'Корзина', icon: Trash2 },
  ];

  const SidebarBody = (
    <>
      <div>
        <div className="flex items-center justify-between px-2 mb-5">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-blue-600 to-indigo-500 flex items-center justify-center text-white font-bold shadow-lg shadow-blue-500/20">V</div>
            <div><div className="font-bold leading-tight">VaultCloud</div><div className="text-[11px] text-sky-400">Unified Core</div></div>
          </div>
          <button onClick={() => setMobileNav(false)} className="lg:hidden p-1 text-zinc-400"><X size={18} /></button>
        </div>

        <div className="flex gap-2 mb-3">
          <button onClick={() => fileInputRef.current?.click()} className="flex-1 py-2.5 px-3 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium flex items-center justify-center gap-1.5 shadow-lg shadow-blue-600/20 transition">
            <Plus size={16} /> Загрузить
          </button>
          <button onClick={async () => { const name = prompt('Название папки:'); if (!name) return; await api('/api/folders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, parentId: currentParentId }) }); loadFiles(); }} title="Создать папку" className={`p-2.5 rounded-xl border transition ${dark ? 'border-zinc-800 hover:bg-zinc-800' : 'border-slate-200 hover:bg-slate-100'}`}>
            <FolderPlus size={18} />
          </button>
        </div>

        <select value={policy} onChange={(e) => changePolicy(e.target.value)} className={`w-full mb-5 px-2.5 py-2 rounded-xl text-xs border outline-none ${dark ? 'bg-zinc-900 border-zinc-800 text-zinc-300' : 'bg-slate-50 border-slate-200'}`}>
          <option value="raid1">🛡 RAID-1 (без TG как опоры)</option>
          <option value="no_tg">🚫 Строго без Telegram</option>
          <option value="raid1_all">🛡 RAID-1 + Telegram</option>
          <option value="tg_only">✈ Только Telegram</option>
          {enabledPlugins.map((p) => <option key={p.id} value={`plugin:${p.slug}`}>[{p.badge}] Только {p.name}</option>)}
        </select>

        <nav className="space-y-1">
          {navItems.map((item) => (
            <button key={item.id} onClick={() => { setTab(item.id as any); setSelectedFile(null); setSelectedIds([]); setMobileNav(false); }} className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-medium transition ${tab === item.id ? 'bg-blue-500/15 text-blue-400' : dark ? 'text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200' : 'text-slate-600 hover:bg-slate-100'}`}>
              <item.icon size={18} /> {item.label}
            </button>
          ))}
        </nav>
      </div>
      <button onClick={() => { localStorage.removeItem('vc_token'); setToken(null); }} className="flex items-center gap-2 text-xs text-zinc-400 hover:text-red-400 px-3 py-2">
        <LogOut size={15} /> Выйти из аккаунта
      </button>
    </>
  );

  return (
    <div
      className={`h-screen overflow-hidden flex ${audioIndex !== null ? 'pb-20' : ''} ${dark ? 'bg-[#09090B] text-zinc-100' : 'bg-slate-50 text-slate-900'}`}
      onDragOver={(e) => {
        if (isExternalFileDrag(e)) { e.preventDefault(); setIsDraggingExternal(true); }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) { setIsDraggingExternal(false); setDropTargetId(null); }
      }}
      onDrop={(e) => {
        if (isExternalFileDrag(e)) {
          e.preventDefault();
          setIsDraggingExternal(false);
          setDropTargetId(null);
          if (e.dataTransfer.files?.length) uploadBatch(e.dataTransfer.files);
        }
      }}
    >
      <input type="file" multiple ref={fileInputRef} className="hidden" onChange={(e) => { if (e.target.files?.length) uploadBatch(e.target.files); e.target.value = ''; }} />
      <input
        type="file"
        ref={repairInputRef}
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          const tid = repairTargetIdRef.current;
          e.target.value = '';
          repairTargetIdRef.current = null;
          if (f && tid) uploadFile(f, undefined, tid);
        }}
      />

      {isDraggingExternal && !dropTargetId && (
        <div className="fixed inset-0 z-50 bg-blue-600/20 backdrop-blur-sm border-4 border-dashed border-blue-500 flex items-center justify-center pointer-events-none">
          <div className="p-8 rounded-2xl bg-zinc-900 text-white text-center"><Upload size={48} className="mx-auto mb-3 text-blue-500" /><div className="font-semibold text-lg">Отпустите файлы для загрузки ({policy.toUpperCase()})</div><div className="text-xs text-zinc-400 mt-1">Если такой файл уже есть и у него битые чанки — они починятся автоматически</div></div>
        </div>
      )}

      <aside className={`hidden lg:flex w-64 shrink-0 border-r flex-col justify-between p-4 ${dark ? 'bg-[#111114] border-zinc-800/80' : 'bg-white border-slate-200'}`}>
        {SidebarBody}
      </aside>

      {mobileNav && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className={`w-64 h-full border-r flex flex-col justify-between p-4 ${dark ? 'bg-[#111114] border-zinc-800' : 'bg-white border-slate-200'}`}>
            {SidebarBody}
          </div>
          <div className="flex-1 bg-black/60" onClick={() => setMobileNav(false)} />
        </div>
      )}

      <div className="flex-1 flex flex-col min-w-0">
        <header className={`h-16 shrink-0 border-b px-4 sm:px-6 flex items-center justify-between gap-3 ${dark ? 'bg-[#111114]/90 border-zinc-800/80' : 'bg-white border-slate-200'}`}>
          <div className="flex items-center gap-3 flex-1 min-w-0">
            <button onClick={() => setMobileNav(true)} className="lg:hidden p-2 rounded-lg border border-zinc-800"><Menu size={18} /></button>
            <div className="relative flex-1 max-w-xl">
              <Search size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-zinc-400" />
              <input type="text" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Поиск по имени, описанию и тегам..." className={`w-full pl-10 pr-4 py-2 rounded-xl text-sm border outline-none ${dark ? 'bg-zinc-900/90 border-zinc-800 focus:border-blue-500/60' : 'bg-slate-100 border-transparent'}`} />
            </div>
          </div>
          <div className="flex items-center gap-2.5 shrink-0">
            <TaskDock
              mode="pill"
              replicationJobs={replicationJobs}
              downloadState={downloadState}
              uploadState={uploadState}
              hasAudioBar={audioIndex !== null}
              onToggleUploadPause={() => {
                if (!uploadState) return;
                uploadCtrl.current.paused = !uploadCtrl.current.paused;
                setUploadState({ ...uploadState, paused: uploadCtrl.current.paused });
              }}
              onCancelUpload={() => { uploadCtrl.current.cancelled = true; }}
              onDismissOrCancelReplication={async (id) => {
                await api(`/api/replications/${id}`, { method: 'DELETE' });
                loadReplications();
              }}
            />
            <span className="hidden sm:flex text-xs px-2.5 py-1.5 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 items-center gap-1.5"><ShieldCheck size={14} /> AES-256-GCM</span>
            <button onClick={() => setDark(!dark)} className={`p-2 rounded-xl border ${dark ? 'border-zinc-800 hover:bg-zinc-800' : 'border-slate-200'}`}>{dark ? <Sun size={17} /> : <Moon size={17} />}</button>
          </div>
        </header>

        <div className="flex-1 flex overflow-hidden relative">
          <main className="flex-1 overflow-y-auto p-5 sm:p-6">
            {(tab === 'files' || tab === 'trash') && (
              <>
                {pendingUploads.length > 0 && (
                  <div className="mb-4 p-3 rounded-xl border border-amber-500/30 bg-amber-500/10 text-xs space-y-1.5">
                    <div className="font-semibold text-amber-400">Незавершенные загрузки:</div>
                    {pendingUploads.map((p) => (
                      <div key={p.id} className="flex justify-between items-center">
                        <span>{p.name} ({p.done_chunks}/{p.total_chunks} ч. • {formatBytes(p.size_bytes)})</span>
                        <button onClick={async () => { await api(`/api/uploads/${p.id}`, { method: 'DELETE' }); loadFiles(); }} className="text-red-400 hover:underline">Удалить</button>
                      </div>
                    ))}
                  </div>
                )}

                {tab === 'files' && selectedIds.length > 1 && (
                  <div className="mb-4 p-2.5 px-4 rounded-xl bg-blue-600/15 border border-blue-500/30 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-blue-300">Выбрано: {selectedIds.length} об.</span>
                    <div className="flex flex-wrap gap-1.5">
                      <button onClick={() => openMoveModal(selectedIds)} className="px-2.5 py-1 rounded-lg bg-blue-600 hover:bg-blue-500 text-white flex items-center gap-1"><FolderInput size={13} /> Переместить</button>
                      <button onClick={() => setBulkTagModal({ ids: selectedIds, addText: '', removeText: '' })} className="px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white flex items-center gap-1"><Tag size={13} /> Теги</button>
                      <button onClick={async () => {
                        if (!confirm(`Переместить в корзину (${selectedIds.length} об.)?`)) return;
                        await Promise.all(selectedIds.map((id) => api(`/api/files/${id}?hard=false`, { method: 'DELETE' })));
                        setSelectedIds([]); setSelectedFile(null); loadFiles();
                      }} className="px-2.5 py-1 rounded-lg bg-red-500/20 hover:bg-red-500/30 text-red-300 flex items-center gap-1"><Trash2 size={13} /> В корзину</button>
                      <button onClick={() => setSelectedIds([])} className="px-2 py-1 rounded-lg border border-zinc-700 text-zinc-300">Снять</button>
                    </div>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                  <div className="flex items-center flex-wrap gap-1.5 text-sm">
                    {tab === 'trash' ? (
                      <div className="flex items-center gap-4">
                        <span className="font-semibold text-lg">Корзина</span>
                        {files.length > 0 && <button onClick={async () => { if (!confirm('Очистить всю корзину?')) return; await api('/api/trash', { method: 'DELETE' }); setSelectedFile(null); loadFiles(); }} className="px-3 py-1 rounded-lg bg-red-500/15 text-red-400 text-xs font-medium">Очистить корзину</button>}
                      </div>
                    ) : breadcrumbs.map((b, i) => {
                      const isTarget = (b.id === null && dropTargetRoot) || (b.id !== null && dropTargetId === b.id);
                      return (
                        <React.Fragment key={i}>
                          {i > 0 && <ChevronRight size={15} className="text-zinc-500" />}
                          <button
                            onClick={() => { setBreadcrumbs(breadcrumbs.slice(0, i + 1)); setSelectedIds([]); setSelectedFile(null); }}
                            onDragOver={(e) => {
                              if (!isInternalNodeDrag(e)) return;
                              e.preventDefault();
                              if (b.id === null) setDropTargetRoot(true);
                              else setDropTargetId(b.id);
                            }}
                            onDragLeave={() => { if (b.id === null) setDropTargetRoot(false); else setDropTargetId(null); }}
                            onDrop={(e) => onBreadcrumbDrop(e, b.id)}
                            className={`px-1.5 py-0.5 rounded-lg transition ${
                              isTarget ? 'bg-blue-600/25 ring-2 ring-blue-500 text-blue-300' : i === breadcrumbs.length - 1 ? 'font-semibold text-lg' : 'text-zinc-400 hover:text-blue-400'
                            }`}
                          >
                            {b.name}
                          </button>
                        </React.Fragment>
                      );
                    })}
                    <span className="text-xs text-zinc-500 font-mono ml-2 hidden sm:inline">
                      {folderSummary.count} ф. • {formatBytes(folderSummary.bytes)}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <div className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-xs ${dark ? 'bg-zinc-900 border-zinc-800' : 'bg-white border-slate-200'}`}>
                      <ArrowUpDown size={13} className="text-zinc-400" />
                      <select value={sortBy} onChange={(e) => setSortBy(e.target.value as any)} className="bg-transparent outline-none cursor-pointer">
                        <option value="newest" className="bg-zinc-900">Сначала новые</option>
                        <option value="oldest" className="bg-zinc-900">Сначала старые</option>
                        <option value="largest" className="bg-zinc-900">Сначала крупные</option>
                        <option value="name" className="bg-zinc-900">По имени</option>
                      </select>
                    </div>
                    <div className={`flex border rounded-xl p-0.5 ${dark ? 'border-zinc-800 bg-zinc-900' : 'border-slate-200 bg-white'}`}>
                      <button onClick={() => setViewMode('grid')} className={`p-1.5 rounded-lg ${viewMode === 'grid' ? 'bg-blue-600 text-white' : 'text-zinc-400'}`}><Grid size={15} /></button>
                      <button onClick={() => setViewMode('list')} className={`p-1.5 rounded-lg ${viewMode === 'list' ? 'bg-blue-600 text-white' : 'text-zinc-400'}`}><List size={15} /></button>
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 mb-2.5">
                  <button onClick={() => setServiceFilter('ALL')} className={`px-2.5 py-1 rounded-lg text-[11px] font-medium transition ${serviceFilter === 'ALL' ? 'bg-blue-600 text-white' : dark ? 'bg-zinc-900 text-zinc-400 hover:text-white border border-zinc-800' : 'bg-white border text-slate-600'}`}>Все</button>
                  <button onClick={() => setServiceFilter('tg')} className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold transition ${serviceFilter === 'tg' ? 'bg-sky-500 text-white' : dark ? 'bg-zinc-900 text-sky-400 border border-zinc-800' : 'bg-white border'}`}>TG</button>
                  {plugins.map((p) => (
                    <button key={p.id} onClick={() => setServiceFilter(p.slug)}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold transition border ${serviceFilter === p.slug ? 'text-white border-transparent' : dark ? 'bg-zinc-900 text-zinc-300 border-zinc-800 hover:border-zinc-700' : 'bg-white border-slate-200'}`}
                      style={serviceFilter === p.slug ? { backgroundColor: p.color || '#8b5cf6' } : undefined}
                    >
                      {p.badge}
                    </button>
                  ))}
                </div>

                {tab === 'files' && allTags.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 mb-4">
                    <Tag size={12} className="text-zinc-500 mr-0.5" />
                    {allTags.slice(0, 18).map((t) => {
                      const active = activeTagsFilter.includes(t.tag);
                      return (
                        <button key={t.tag} onClick={() => toggleTagFilter(t.tag)}
                          className={`px-2 py-0.5 rounded-full text-[11px] border transition ${
                            active ? 'bg-indigo-600 border-indigo-500 text-white' : dark ? 'bg-zinc-900/70 border-zinc-800 text-zinc-400 hover:text-white' : 'bg-white border-slate-200 text-slate-600'
                          }`}>
                          #{t.tag} <span className="opacity-60">{t.count}</span>
                        </button>
                      );
                    })}
                    {activeTagsFilter.length > 0 && (
                      <button onClick={() => setActiveTagsFilter([])} className="text-[11px] text-red-400 hover:underline ml-1">сбросить</button>
                    )}
                  </div>
                )}

                {visibleFiles.length === 0 ? (
                  <div className="text-center py-20 text-zinc-500 text-sm">Здесь пока пусто. Перетащите файлы в окно или нажмите «Загрузить».</div>
                ) : viewMode === 'grid' ? (
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3.5 pb-12">
                    {visibleFiles.map((f) => {
                      const isSel = selectedIds.includes(f.id) || selectedFile?.id === f.id;
                      const isFolder = f.type === 'folder';
                      const isDropHere = isFolder && dropTargetId === f.id;
                      const resumePos = Number(f.watch_position_sec || 0);
                      const ext = fileExt(f.name);
                      return (
                        <div
                          key={f.id}
                          draggable={tab === 'files'}
                          onDragStart={(e) => startInternalDrag(e, f)}
                          onDragOver={isFolder && tab === 'files' ? (e) => onFolderDragOver(e, f.id) : undefined}
                          onDragLeave={isFolder ? () => setDropTargetId((cur) => (cur === f.id ? null : cur)) : undefined}
                          onDrop={isFolder && tab === 'files' ? (e) => onFolderDrop(e, f.id) : undefined}
                          onMouseEnter={() => handleVideoHover(f)}
                          onMouseLeave={cancelVideoHover}
                          onClick={(e) => handleCardClick(e, f)}
                          onDoubleClick={() => openFile(f)}
                          onContextMenu={(e) => { e.preventDefault(); setSelectedFile(f); if (!selectedIds.includes(f.id)) setSelectedIds([f.id]); setContextMenu({ x: e.clientX, y: e.clientY, file: f }); }}
                          className={`group p-3 rounded-2xl border cursor-pointer transition flex flex-col justify-between gap-2.5 ${
                            isDropHere
                              ? 'border-blue-400 ring-2 ring-blue-500 bg-blue-500/15 scale-[1.02]'
                              : isSel
                                ? 'border-blue-500 ring-2 ring-blue-500/20 bg-blue-500/[0.04]'
                                : dark ? 'bg-[#151519] border-zinc-800/80 hover:border-zinc-700 hover:bg-[#19191f]' : 'bg-white border-slate-200 hover:border-slate-300'
                          }`}
                        >
                          <div className={`relative aspect-video w-full rounded-xl overflow-hidden border flex items-center justify-center ${
  f.type === 'file' && f.has_thumb ? 'bg-black/60 border-zinc-800/60' : `bg-gradient-to-br ${getCardSlotGrad(f)}`
}`}>
  {f.type === 'file' && f.has_thumb ? (
    <>
      <img
        src={thumbUrl(f)}
        alt={f.name}
        loading="lazy"
        className="w-full h-full object-cover object-center group-hover:scale-105 transition-transform duration-300"
      />
      <div className="absolute inset-x-0 bottom-0 h-14 bg-gradient-to-t from-black/85 via-black/30 to-transparent pointer-events-none" />
      {isVideoFile(f) && (
        <div className="absolute inset-0 flex items-center justify-center bg-black/15 group-hover:bg-black/30 transition">
          <div className="w-10 h-10 rounded-full bg-black/65 group-hover:bg-blue-600/90 backdrop-blur-sm border border-white/15 flex items-center justify-center text-white shadow-lg transition">
            <Play size={17} className="ml-0.5" />
          </div>
        </div>
      )}
    </>
  ) : (
                              <div className="flex flex-col items-center gap-1.5">
                                {getIcon(f, 30)}
                                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-black/30 text-zinc-400">
                                  {isFolder ? 'ПАПКА' : (ext || 'ФАЙЛ')}
                                </span>
                              </div>
                            )}

                            {isVideoFile(f) && f.duration_sec > 0 && (
                              <span className="absolute bottom-2 right-1.5 px-1.5 py-0.5 rounded bg-black/75 text-[10px] font-mono text-white">{formatTime(f.duration_sec)}</span>
                            )}
                            {isVideoFile(f) && resumePos >= 10 && (
                              <>
                                <span className="absolute bottom-2 left-1.5 px-1.5 py-0.5 rounded bg-zinc-900/85 border border-white/15 text-[10px] font-medium text-sky-300 backdrop-blur-sm">
                                  Продолжить с {formatTime(resumePos)}
                                </span>
                                {Number(f.duration_sec || 0) > 0 && (
                                  <div className="absolute bottom-0 left-0 right-0 h-1 bg-white/20">
                                    <div
                                      className="h-full bg-sky-400"
                                      style={{ width: `${Math.min(100, (resumePos / Number(f.duration_sec)) * 100)}%` }}
                                    />
                                  </div>
                                )}
                              </>
                            )}

                            <div className="absolute top-1.5 right-1.5 flex items-center gap-1 opacity-0 group-hover:opacity-100 transition">
                              {tab === 'trash' ? (
                                <>
                                  <button onClick={(e) => { e.stopPropagation(); api(`/api/files/${f.id}/restore`, { method: 'POST' }).then(loadFiles); }} title="Восстановить" className="p-1.5 rounded-lg bg-black/70 text-emerald-400 hover:bg-emerald-600 hover:text-white"><RotateCcw size={12} /></button>
                                  <button onClick={(e) => { e.stopPropagation(); deleteFile(f.id, true); }} title="Удалить навсегда" className="p-1.5 rounded-lg bg-black/70 text-red-400 hover:bg-red-600 hover:text-white"><Trash2 size={12} /></button>
                                </>
                              ) : (
                                <>
                                  {f.type === 'file' && (
                                    <>
                                      <button onClick={(e) => { e.stopPropagation(); setReplicateFile(f); }} title="Реплицировать" className="p-1.5 rounded-lg bg-black/70 text-indigo-300 hover:bg-indigo-600 hover:text-white"><CopyCheck size={12} /></button>
                                      <button onClick={(e) => { e.stopPropagation(); startDownload(f); }} title="Скачать" className="p-1.5 rounded-lg bg-black/70 text-blue-300 hover:bg-blue-600 hover:text-white"><Download size={12} /></button>
                                    </>
                                  )}
                                  <button onClick={(e) => { e.stopPropagation(); deleteFile(f.id, false); }} title="В корзину" className="p-1.5 rounded-lg bg-black/70 text-zinc-300 hover:text-red-400"><Trash2 size={12} /></button>
                                </>
                              )}
                            </div>
                          </div>

                          <div className="min-w-0">
                            <div className="font-medium text-sm truncate" title={f.name}>{f.name}</div>
                            {f.description && <div className="text-[11px] text-zinc-500 truncate mt-0.5">{f.description}</div>}
                            <div className="text-[11px] text-zinc-400 font-mono mt-1 flex items-center justify-between gap-2">
                              <span>{isFolder ? (isDropHere ? 'Отпустите для переноса' : 'Папка') : `${formatBytes(f.size_bytes)} • ${f.chunks_count} ч.`}</span>
                              <span className="text-zinc-500">{formatShortDate(f.created_at)}</span>
                            </div>
                          </div>

                          {(f.tags?.length > 0 || f.type === 'file') && (
                            <div className="flex flex-wrap items-center gap-1 pt-1.5 border-t border-zinc-800/60">
                              {f.type === 'file' && renderMirrorBadges(f)}
                              {(f.tags || []).slice(0, 3).map((t: string) => (
                                <button key={t} onClick={(e) => { e.stopPropagation(); toggleTagFilter(t); }} className="text-[10px] px-1.5 py-0.5 rounded-full bg-zinc-800/90 text-zinc-300 hover:bg-indigo-600 hover:text-white">#{t}</button>
                              ))}
                              {(f.tags || []).length > 3 && <span className="text-[10px] text-zinc-500">+{f.tags.length - 3}</span>}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className={`rounded-2xl border overflow-hidden ${dark ? 'bg-[#151519] border-zinc-800' : 'bg-white border-slate-200'}`}>
                    <table className="w-full text-sm text-left">
                      <thead className="text-xs text-zinc-400 border-b border-zinc-800"><tr><th className="p-3">Имя</th><th className="p-3">Размер</th><th className="p-3">Теги</th><th className="p-3">Дата</th><th className="p-3">Сервисы</th><th className="p-3 text-right">Действия</th></tr></thead>
                      <tbody>
                        {visibleFiles.map((f) => {
                          const isFolder = f.type === 'folder';
                          const isSel = selectedIds.includes(f.id) || selectedFile?.id === f.id;
                          const isDropHere = isFolder && dropTargetId === f.id;
                          const resumePos = Number(f.watch_position_sec || 0);
                          return (
                            <tr
                              key={f.id}
                              draggable={tab === 'files'}
                              onDragStart={(e) => startInternalDrag(e, f)}
                              onDragOver={isFolder && tab === 'files' ? (e) => onFolderDragOver(e, f.id) : undefined}
                              onDragLeave={isFolder ? () => setDropTargetId((cur) => (cur === f.id ? null : cur)) : undefined}
                              onDrop={isFolder && tab === 'files' ? (e) => onFolderDrop(e, f.id) : undefined}
                              onMouseEnter={() => handleVideoHover(f)}
                              onMouseLeave={cancelVideoHover}
                              onClick={(e) => handleCardClick(e, f)}
                              onDoubleClick={() => openFile(f)}
                              onContextMenu={(e) => { e.preventDefault(); setSelectedFile(f); if (!selectedIds.includes(f.id)) setSelectedIds([f.id]); setContextMenu({ x: e.clientX, y: e.clientY, file: f }); }}
                              className={`border-b border-zinc-800/40 hover:bg-zinc-800/30 cursor-pointer ${isDropHere ? 'bg-blue-500/20 ring-1 ring-inset ring-blue-500' : isSel ? 'bg-blue-500/10' : ''}`}
                            >
                              <td className="p-3 flex items-center gap-2.5">
                                {f.has_thumb ? (
                                  <img src={thumbUrl(f)} alt="" className="w-8 h-8 rounded-lg object-cover shrink-0 bg-black/40" />
                                ) : getIcon(f, 18)}
                                <div className="min-w-0">
                                  <div className="truncate max-w-xs">{f.name}</div>
                                  {isVideoFile(f) && resumePos >= 10 && <div className="text-[10px] text-sky-400">▶ с {formatTime(resumePos)}</div>}
                                  {f.description && <div className="text-[10px] text-zinc-500 truncate max-w-xs">{f.description}</div>}
                                </div>
                              </td>
                              <td className="p-3 font-mono text-xs">{isFolder ? '—' : formatBytes(f.size_bytes)}</td>
                              <td className="p-3 text-[10px]">
                                <div className="flex flex-wrap gap-1">
                                  {(f.tags || []).slice(0, 3).map((t: string) => <span key={t} className="px-1.5 py-0.5 rounded-full bg-zinc-800 text-zinc-300">#{t}</span>)}
                                </div>
                              </td>
                              <td className="p-3 font-mono text-xs text-zinc-500">{formatShortDate(f.created_at)}</td>
                              <td className="p-3 text-xs"><div className="flex flex-wrap gap-1">{f.type === 'file' && renderMirrorBadges(f)}</div></td>
                              <td className="p-3 text-right space-x-2">
                                {tab === 'trash' ? (
                                  <><button onClick={(e) => { e.stopPropagation(); api(`/api/files/${f.id}/restore`, { method: 'POST' }).then(loadFiles); }} className="text-emerald-400"><RotateCcw size={15} /></button><button onClick={(e) => { e.stopPropagation(); deleteFile(f.id, true); }} className="text-red-400"><Trash2 size={15} /></button></>
                                ) : (
                                  <>{f.type === 'file' && <><button onClick={(e) => { e.stopPropagation(); setReplicateFile(f); }} className="text-indigo-400"><CopyCheck size={15} /></button><button onClick={(e) => { e.stopPropagation(); openFile(f); }}><Eye size={15} /></button></>}<button onClick={(e) => { e.stopPropagation(); openMoveModal([f.id]); }} title="Переместить" className="text-zinc-400 hover:text-blue-400"><FolderInput size={15} /></button><button onClick={(e) => { e.stopPropagation(); deleteFile(f.id); }} className="text-red-400"><Trash2 size={15} /></button></>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}

            {tab === 'plugins' && (
              <PluginsTab
                dark={dark} api={api} plugins={plugins}
                onReload={() => { loadPlugins(); loadNodes(); loadSettings(); }}
                onConnectNode={openConnectPluginNode}
                onConnectBuiltin={(key) => { if (key === 'tg') { setNodeError(''); setShowTgModal(true); } }}
              />
            )}

            {tab === 'nodes' && (
              <div className="space-y-4 pb-12">
                <div className="flex flex-wrap justify-between items-center gap-3">
                  <h2 className="text-lg font-semibold">Пул аккаунтов и нод ({nodes.length})</h2>
                  <div className="flex flex-wrap gap-2">
                    <button onClick={runManualHeal} disabled={healBusy} className="px-3 py-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-300 text-xs font-medium flex items-center gap-1.5 disabled:opacity-50">
                      <RefreshCw size={14} className={healBusy ? 'animate-spin' : ''} /> {healBusy ? 'Лечение...' : 'Auto-Heal сейчас'}
                    </button>
                    <button onClick={() => { setShowTgModal(true); setNodeError(''); }} className="px-3 py-2 rounded-xl bg-sky-500 hover:bg-sky-600 text-white text-xs font-medium flex items-center gap-1.5"><Send size={14} /> Telegram</button>
                    {enabledPlugins.map((p) => (
                      <button key={p.id} onClick={() => openConnectPluginNode(p)} className="px-3 py-2 rounded-xl text-white text-xs font-medium flex items-center gap-1.5 hover:opacity-90" style={{ backgroundColor: p.color || '#8b5cf6' }}><Plus size={14} /> {p.name}</button>
                    ))}
                  </div>
                </div>
                {healMsg && (
                  <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs flex justify-between items-center">
                    <span>[Auto-Heal] {healMsg}</span>
                    <button onClick={() => setHealMsg(null)}><X size={14} /></button>
                  </div>
                )}
                {nodes.map((n) => (
                  <div key={n.id} className={`p-4 rounded-2xl border space-y-2 ${dark ? 'bg-[#151519] border-zinc-800/80' : 'bg-white border-slate-200'}`}>
                    <div className="flex flex-wrap justify-between items-center gap-4">
                      <div className="flex items-center gap-3">
                        <div className="w-10 h-10 rounded-xl flex items-center justify-center font-bold text-white text-xs" style={nodeBadgeStyle(n)}>{nodeBadgeText(n)}</div>
                        <div>
                          <div className="font-medium flex flex-wrap items-center gap-2">
                            <span>{n.name}</span>
                            {n.role && <span className="text-[10px] px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-300 font-mono uppercase">{n.role}</span>}
                            {n.only_fallback && <span className="text-[10px] px-1.5 py-0.5 rounded bg-zinc-800 text-amber-300 font-mono">РЕЗЕРВ</span>}
                            {n.status === 'online' ? <span className="text-xs text-emerald-400 flex items-center gap-1"><CheckCircle2 size={12} /> Online</span>
                              : n.status === 'disabled' ? <span className="text-xs text-zinc-500">На паузе</span>
                              : <span className="text-xs text-amber-400 flex items-center gap-1"><AlertTriangle size={12} /> Cooldown</span>}
                          </div>
                          <div className="text-xs text-zinc-400 font-mono">{n.meta}</div>
                          {n.settings_json && Object.keys(n.settings_json).length > 0 && (
                            <div className="text-[10px] text-indigo-400 font-mono mt-0.5">override: {JSON.stringify(n.settings_json)}</div>
                          )}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <button onClick={() => openNodeFiles(n)} className={`px-3 py-1.5 rounded-lg border text-xs font-medium flex items-center gap-1.5 ${dark ? 'border-zinc-700 hover:border-blue-500' : 'border-slate-200'}`}>
                          <FolderOpen size={14} className="text-blue-400" /> {n.files_count || 0} ф. • <span className="font-mono text-blue-400">{formatBytes(n.total_bytes)}</span>
                        </button>
                        <button onClick={() => testNodeHealth(n)} disabled={testingNodeId === n.id} title="Проверить" className="p-2 rounded-lg border border-zinc-700 text-sky-400 hover:bg-sky-500/10 disabled:opacity-50"><Activity size={15} className={testingNodeId === n.id ? 'animate-pulse' : ''} /></button>
                        {n.status === 'cooldown' && <button onClick={async () => { await api(`/api/nodes/${n.provider}/${n.id}/reset-cooldown`, { method: 'POST' }); loadNodes(); }} title="Сбросить cooldown" className="p-2 rounded-lg border border-amber-500/40 text-amber-400"><RefreshCw size={15} /></button>}
                        <button onClick={() => setEditingNode(n)} title="Редактировать ноду" className="p-2 rounded-lg border border-zinc-700 text-zinc-200 hover:border-blue-500"><Pencil size={15} /></button>
                        <button onClick={async () => { await api(`/api/nodes/${n.provider}/${n.id}/toggle`, { method: 'PATCH' }); loadNodes(); }} title="Вкл / Пауза" className={`p-2 rounded-lg border ${n.is_active ? 'border-emerald-500/30 text-emerald-400' : 'border-zinc-700 text-zinc-500'}`}><Power size={15} /></button>
                        <button onClick={async () => { if (!confirm('Удалить ноду?')) return; try { await api(`/api/nodes/${n.provider}/${n.id}`, { method: 'DELETE' }); loadNodes(); loadPlugins(); } catch (e: any) { alert(e.message); } }} title="Удалить" className="p-2 rounded-lg border border-zinc-800 text-red-400 hover:bg-red-500/10"><Trash2 size={15} /></button>
                      </div>
                    </div>
                    {nodeTestMsg[n.id] && <div className={`text-xs px-3 py-1.5 rounded-lg font-mono break-all ${nodeTestMsg[n.id].ok ? 'bg-emerald-500/10 text-emerald-400' : 'bg-red-500/10 text-red-400'}`}>{nodeTestMsg[n.id].text}</div>}
                  </div>
                ))}
              </div>
            )}

            {tab === 'logs' && (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <h2 className="text-lg font-semibold flex items-center gap-2">Журнал работы {logLive && <span className="text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 animate-pulse">LIVE</span>}</h2>
                  <div className="flex flex-wrap items-center gap-2">
                    <select value={logLevel} onChange={(e) => setLogLevel(e.target.value)} className={`px-2.5 py-1.5 rounded-lg text-xs border ${dark ? 'bg-zinc-900 border-zinc-800' : 'bg-white'}`}>
                      <option value="ALL">Все уровни</option><option value="INFO">INFO</option><option value="WARN">WARN</option><option value="ERROR">ERROR</option>
                    </select>
                    <select value={logCat} onChange={(e) => setLogCat(e.target.value)} className={`px-2.5 py-1.5 rounded-lg text-xs border ${dark ? 'bg-zinc-900 border-zinc-800' : 'bg-white'}`}>
                      {logCategories.map((c) => <option key={c} value={c}>{c === 'ALL' ? 'Все модули' : c}</option>)}
                    </select>
                    <input type="text" placeholder="Фильтр..." value={logQuery} onChange={(e) => setLogQuery(e.target.value)} className={`px-3 py-1.5 rounded-lg text-xs border w-36 ${dark ? 'bg-zinc-900 border-zinc-800' : 'bg-white'}`} />
                    <button onClick={() => setLogLive(!logLive)} className={`px-3 py-1.5 rounded-lg text-xs border flex items-center gap-1 ${logLive ? 'border-emerald-500/40 text-emerald-400' : 'border-zinc-700 text-zinc-400'}`}>{logLive ? <Pause size={13} /> : <Play size={13} />} {logLive ? 'Пауза' : 'Live'}</button>
                    <button onClick={loadLogs} className="p-1.5 rounded-lg border border-zinc-800"><RefreshCw size={14} /></button>
                    <button onClick={async () => { if (!confirm('Очистить логи?')) return; await api('/api/logs', { method: 'DELETE' }); loadLogs(); }} className="px-3 py-1.5 rounded-lg border border-red-500/30 text-red-400 text-xs">Очистить</button>
                  </div>
                </div>
                <div className={`rounded-xl border font-mono text-xs overflow-hidden ${dark ? 'bg-[#0C0C0F] border-zinc-800' : 'bg-white border-slate-200'}`}>
                  <div className="max-h-[68vh] overflow-y-auto divide-y divide-zinc-800/40">
                    {logs.length === 0 ? <div className="p-8 text-center text-zinc-500">Логи отсутствуют</div> : logs.map((l) => (
                      <div key={l.id} className="px-4 py-2.5 hover:bg-zinc-800/25 flex flex-wrap items-baseline gap-2.5">
                        <span className="text-zinc-500 shrink-0">{new Date(l.created_at).toLocaleTimeString('ru-RU')}</span>
                        <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold shrink-0 ${l.level === 'ERROR' ? 'bg-red-500/20 text-red-400' : l.level === 'WARN' ? 'bg-amber-500/20 text-amber-400' : 'bg-emerald-500/15 text-emerald-400'}`}>{l.level}</span>
                        <span className="px-1.5 py-0.5 rounded bg-blue-500/15 text-blue-400 text-[10px] font-semibold shrink-0">{l.category}</span>
                        <span className="flex-1 break-all">{l.message}</span>
                        {l.meta && <span className="text-[11px] text-zinc-500 break-all">{JSON.stringify(l.meta)}</span>}
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {tab === 'settings' && settings && (
              <div className="max-w-4xl space-y-6 pb-12">
                <form onSubmit={async (e) => {
                  e.preventDefault();
                  const u = await api('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(settings) });
                  setSettings(u); setPolicy(u.default_policy); localStorage.setItem('vc_policy', u.default_policy);
                  setSettingsSaved(true); setTimeout(() => setSettingsSaved(false), 2200);
                }} className="space-y-5">
                  <div className="flex items-center justify-between">
                    <div><h2 className="text-lg font-semibold">Общие настройки кластера</h2><p className="text-xs text-zinc-400">Применяется на лету без перезагрузки</p></div>
                    <button type="submit" className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium flex items-center gap-1.5"><Save size={15} /> {settingsSaved ? 'Сохранено!' : 'Сохранить'}</button>
                  </div>

                  <div className={`p-5 rounded-2xl border grid grid-cols-1 md:grid-cols-3 gap-4 text-xs ${dark ? 'bg-[#151519] border-zinc-800' : 'bg-white border-slate-200'}`}>
                    <div><label className="text-zinc-400 block mb-1">Режим скачивания</label>
                      <select value={settings.download_mode || 'assembled'} onChange={(e) => setSettings({ ...settings, download_mode: e.target.value })} className={`w-full px-3 py-2 rounded-lg border ${dark ? 'bg-zinc-950 border-zinc-800' : 'bg-slate-50'}`}>
                        <option value="assembled">📦 Сначала собрать на сервере</option><option value="stream">⚡ Прямой поток</option>
                      </select>
                    </div>
                    <div><label className="text-zinc-400 block mb-1">Потоки сборки (1–8)</label><input type="number" min={1} max={8} value={settings.download_concurrency ?? 4} onChange={(e) => setSettings({ ...settings, download_concurrency: Number(e.target.value) })} className={`w-full px-3 py-2 rounded-lg border ${dark ? 'bg-zinc-950 border-zinc-800' : 'bg-slate-50'}`} /></div>
                    <div><label className="text-zinc-400 block mb-1">Размер чанка (МБ)</label><input type="number" min={1} max={190} value={settings.chunk_size_mb} onChange={(e) => setSettings({ ...settings, chunk_size_mb: Number(e.target.value) })} className={`w-full px-3 py-2 rounded-lg border ${dark ? 'bg-zinc-950 border-zinc-800' : 'bg-slate-50'}`} /></div>
                    <div><label className="text-zinc-400 block mb-1">Потоки загрузки браузера (1–8)</label><input type="number" min={1} max={8} value={settings.client_concurrency} onChange={(e) => setSettings({ ...settings, client_concurrency: Number(e.target.value) })} className={`w-full px-3 py-2 rounded-lg border ${dark ? 'bg-zinc-950 border-zinc-800' : 'bg-slate-50'}`} /></div>
                    <div><label className="text-zinc-400 block mb-1">Предзагрузка плеером (0–6)</label><input type="number" min={0} max={6} value={settings.prefetch_chunks ?? 2} onChange={(e) => setSettings({ ...settings, prefetch_chunks: Number(e.target.value) })} className={`w-full px-3 py-2 rounded-lg border ${dark ? 'bg-zinc-950 border-zinc-800' : 'bg-slate-50'}`} /></div>
                    <div><label className="text-zinc-400 block mb-1">Политика по умолчанию</label>
                      <select value={settings.default_policy} onChange={(e) => setSettings({ ...settings, default_policy: e.target.value })} className={`w-full px-3 py-2 rounded-lg border ${dark ? 'bg-zinc-950 border-zinc-800' : 'bg-slate-50'}`}>
                        <option value="raid1">RAID-1 (без TG как опоры)</option>
                        <option value="no_tg">Строго без Telegram</option>
                        <option value="raid1_all">RAID-1 + Telegram</option>
                        <option value="tg_only">Только Telegram</option>
                        {enabledPlugins.map((p) => <option key={p.id} value={`plugin:${p.slug}`}>Только {p.name}</option>)}
                      </select>
                    </div>
                    <div><label className="text-zinc-400 block mb-1">TG API ID</label><input type="number" value={settings.tg_api_id || ''} onChange={(e) => setSettings({ ...settings, tg_api_id: Number(e.target.value) })} className={`w-full px-3 py-2 rounded-lg border font-mono ${dark ? 'bg-zinc-950 border-zinc-800' : 'bg-slate-50'}`} /></div>
                    <div className="md:col-span-2"><label className="text-zinc-400 block mb-1">TG API Hash</label><input type="text" value={settings.tg_api_hash || ''} onChange={(e) => setSettings({ ...settings, tg_api_hash: e.target.value })} className={`w-full px-3 py-2 rounded-lg border font-mono ${dark ? 'bg-zinc-950 border-zinc-800' : 'bg-slate-50'}`} /></div>
                    <div><label className="text-zinc-400 block mb-1">Кэш чанков (сек)</label><input type="number" value={settings.cache_chunk_ttl_sec} onChange={(e) => setSettings({ ...settings, cache_chunk_ttl_sec: Number(e.target.value) })} className={`w-full px-3 py-2 rounded-lg border ${dark ? 'bg-zinc-950 border-zinc-800' : 'bg-slate-50'}`} /></div>
                    <div><label className="text-zinc-400 block mb-1">Кэш ссылок (сек)</label><input type="number" value={settings.cache_url_ttl_sec} onChange={(e) => setSettings({ ...settings, cache_url_ttl_sec: Number(e.target.value) })} className={`w-full px-3 py-2 rounded-lg border ${dark ? 'bg-zinc-950 border-zinc-800' : 'bg-slate-50'}`} /></div>
                    <div><label className="text-zinc-400 block mb-1">Хранить логов (шт)</label><input type="number" value={settings.log_retention_limit} onChange={(e) => setSettings({ ...settings, log_retention_limit: Number(e.target.value) })} className={`w-full px-3 py-2 rounded-lg border ${dark ? 'bg-zinc-950 border-zinc-800' : 'bg-slate-50'}`} /></div>
                    <label className="flex items-center gap-2 cursor-pointer"><input type="checkbox" checked={settings.log_chunk_details} onChange={(e) => setSettings({ ...settings, log_chunk_details: e.target.checked })} /> Логировать каждый чанк</label>
                    <label className="flex items-center gap-2 cursor-pointer"><input type="checkbox" checked={settings.allow_registration} onChange={(e) => setSettings({ ...settings, allow_registration: e.target.checked })} /> Разрешить регистрацию</label>
                  </div>
                </form>

                <div className={`p-4 rounded-2xl border flex flex-wrap items-center justify-between gap-3 text-xs ${dark ? 'bg-[#151519] border-zinc-800' : 'bg-white border-slate-200'}`}>
                  <span className="text-zinc-400">Роли балансировщика (HOT/WARM/COLD), веса, резерв Telegram, квоты и лимиты настраиваются во вкладке «Сервисы».</span>
                  <button type="button" onClick={() => setTab('plugins')} className="px-3.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-medium">Открыть «Сервисы»</button>
                </div>
              </div>
            )}

            {tab === 'analytics' && analytics && (
              <AnalyticsTab dark={dark} data={analytics} onRefresh={loadAnalytics} />
            )}
          </main>

          {(tab === 'files' || tab === 'trash') && selectedFile && (
            <>
              <div className="fixed inset-0 bg-black/50 z-30 xl:hidden" onClick={() => setSelectedFile(null)} />
              <aside className={`fixed xl:static inset-y-0 right-0 z-40 w-80 shrink-0 border-l p-5 overflow-y-auto flex flex-col gap-4 shadow-2xl xl:shadow-none ${dark ? 'bg-[#111114] border-zinc-800/80' : 'bg-white border-slate-200'}`}>
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-zinc-400 uppercase tracking-wider">
                    {selectedFile.type === 'folder' ? 'Папка' : 'Детали файла'}
                  </span>
                  <button onClick={() => setSelectedFile(null)} className="p-1 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-800"><X size={16} /></button>
                </div>

                {selectedFile.type === 'file' && selectedFile.has_thumb && (
                  <div className="relative rounded-xl overflow-hidden border border-zinc-800 bg-black/50">
                    <img src={thumbUrl(selectedFile)} alt={selectedFile.name} className="w-full h-36 object-cover cursor-pointer" onClick={() => openFile(selectedFile)} />
                    {tab !== 'trash' && (
                      <button
                        title="Удалить миниатюру"
                        onClick={async () => {
                          await api(`/api/files/${selectedFile.id}/thumbnail`, { method: 'DELETE' });
                          setFiles((prev) => prev.map((x) => (x.id === selectedFile.id ? { ...x, has_thumb: false } : x)));
                          setSelectedFile((cur: any) => (cur ? { ...cur, has_thumb: false } : cur));
                        }}
                        className="absolute top-1.5 right-1.5 p-1 rounded-lg bg-black/70 text-zinc-300 hover:text-red-400"
                      >
                        <X size={13} />
                      </button>
                    )}
                  </div>
                )}

                {tab === 'trash' ? (
                  <div className="flex items-start gap-3">
                    <div className={`w-11 h-11 rounded-xl border flex items-center justify-center shrink-0 ${getIconBg(selectedFile)}`}>{getIcon(selectedFile, 22)}</div>
                    <div className="min-w-0">
                      <div className="font-semibold text-sm break-all leading-snug">{selectedFile.name}</div>
                      <div className="text-[11px] text-zinc-500 flex items-center gap-1 mt-1"><Calendar size={11} /> {formatShortDate(selectedFile.created_at)}</div>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-2.5 text-xs">
                    <div>
                      <label className="text-[11px] text-zinc-400 block mb-1">Название</label>
                      <input
                        ref={metaNameRef}
                        value={metaName}
                        onChange={(e) => setMetaName(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter') saveMetadata(); }}
                        className={`w-full px-2.5 py-1.5 rounded-lg border outline-none focus:border-blue-500 ${dark ? 'bg-zinc-950 border-zinc-800' : 'bg-slate-50 border-slate-200'}`}
                      />
                    </div>
                    <div>
                      <label className="text-[11px] text-zinc-400 block mb-1">Описание</label>
                      <textarea
                        rows={2}
                        value={metaDesc}
                        onChange={(e) => setMetaDesc(e.target.value)}
                        placeholder="Заметка к файлу или папке..."
                        className={`w-full px-2.5 py-1.5 rounded-lg border outline-none focus:border-blue-500 resize-none ${dark ? 'bg-zinc-950 border-zinc-800' : 'bg-slate-50 border-slate-200'}`}
                      />
                    </div>
                    <div>
                      <label className="text-[11px] text-zinc-400 block mb-1">Теги</label>
                      <div className="flex flex-wrap gap-1 mb-1.5">
                        {metaTags.map((t) => (
                          <span key={t} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-indigo-500/20 text-indigo-300 text-[11px]">
                            #{t}
                            <button type="button" onClick={() => setMetaTags(metaTags.filter((x) => x !== t))} className="hover:text-white"><X size={10} /></button>
                          </span>
                        ))}
                      </div>
                      <div className="flex gap-1">
                        <input
                          list="vc-tag-suggestions"
                          value={tagDraft}
                          onChange={(e) => setTagDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); addTagFromDraft(); }
                          }}
                          placeholder="добавить тег + Enter"
                          className={`flex-1 px-2.5 py-1.5 rounded-lg border outline-none focus:border-blue-500 ${dark ? 'bg-zinc-950 border-zinc-800' : 'bg-slate-50 border-slate-200'}`}
                        />
                        <datalist id="vc-tag-suggestions">
                          {allTags.map((t) => <option key={t.tag} value={t.tag} />)}
                        </datalist>
                        <button type="button" onClick={addTagFromDraft} className="px-2.5 rounded-lg border border-zinc-700 hover:bg-zinc-800"><Plus size={14} /></button>
                      </div>
                    </div>
                    <button
                      onClick={saveMetadata}
                      disabled={metaSaving}
                      className="w-full py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-white font-medium flex items-center justify-center gap-1.5 disabled:opacity-50"
                    >
                      {metaSaved ? <><Check size={13} className="text-emerald-400" /> Сохранено</> : <><Save size={13} /> {metaSaving ? 'Сохранение...' : 'Сохранить изменения'}</>}
                    </button>
                    <div className="text-[11px] text-zinc-500 flex items-center gap-1"><Calendar size={11} /> {formatShortDate(selectedFile.created_at)}</div>
                  </div>
                )}

                {selectedFile.type === 'file' && (
                  <div className={`p-3.5 rounded-xl border space-y-2 text-xs ${dark ? 'bg-zinc-950/70 border-zinc-800' : 'bg-slate-50 border-slate-200'}`}>
                    <div className="flex justify-between"><span className="text-zinc-400">Размер</span><span className="font-mono font-medium">{formatBytes(selectedFile.size_bytes)}</span></div>
                    <div className="flex justify-between"><span className="text-zinc-400">Чанков</span><span className="font-mono font-medium">{selectedFile.chunks_count}</span></div>
                    {selectedFile.duration_sec > 0 && <div className="flex justify-between"><span className="text-zinc-400">Длительность</span><span className="font-mono font-medium">{formatTime(selectedFile.duration_sec)}</span></div>}
                    {Number(selectedFile.watch_position_sec || 0) >= 10 && <div className="flex justify-between"><span className="text-zinc-400">Остановка</span><span className="font-mono font-medium text-sky-400">{formatTime(Number(selectedFile.watch_position_sec))}</span></div>}
                    <div className="pt-1 border-t border-zinc-800/70">
                      <div className="flex items-center justify-between mb-1.5">
                        <span className="text-zinc-400">Зеркала</span>
                        {tab !== 'trash' && <button onClick={() => setReplicateFile(selectedFile)} className="text-[11px] text-indigo-400 hover:underline">+ Добавить</button>}
                      </div>
                      <div className="flex flex-wrap gap-1">{renderMirrorBadges(selectedFile)}</div>
                    </div>
                  </div>
                )}

                <div className="space-y-2">
                  {tab === 'trash' ? (
                    <>
                      <button onClick={() => api(`/api/files/${selectedFile.id}/restore`, { method: 'POST' }).then(() => { setSelectedFile(null); loadFiles(); })} className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium flex items-center justify-center gap-1.5"><RotateCcw size={14} /> Восстановить</button>
                      <button onClick={() => deleteFile(selectedFile.id, true)} className="w-full py-2.5 rounded-xl bg-red-600 hover:bg-red-500 text-white text-xs font-medium flex items-center justify-center gap-1.5"><Trash2 size={14} /> Удалить навсегда</button>
                    </>
                  ) : selectedFile.type === 'folder' ? (
                    <>
                      <button onClick={() => openFile(selectedFile)} className="w-full py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium">Открыть папку</button>
                      <button onClick={() => openMoveModal([selectedFile.id])} className="w-full py-2 rounded-xl border border-zinc-700 hover:bg-zinc-800 text-xs font-medium flex items-center justify-center gap-1.5"><FolderInput size={14} /> Переместить в…</button>
                      <button onClick={() => deleteFile(selectedFile.id, false)} className="w-full py-2.5 rounded-xl border border-zinc-700 text-zinc-300 text-xs font-medium flex items-center justify-center gap-1.5"><Trash2 size={14} /> В корзину</button>
                    </>
                  ) : (
                    <>
                      {(isVideoFile(selectedFile) || isAudioFile(selectedFile) || isImageFile(selectedFile)) && (
                        <button onClick={() => openFile(selectedFile)} className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium flex items-center justify-center gap-1.5"><Play size={14} /> Открыть</button>
                      )}
                      <button onClick={() => startDownload(selectedFile)} className="w-full py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium flex items-center justify-center gap-1.5"><Download size={14} /> Скачать файл</button>
                      <div className="grid grid-cols-2 gap-2">
                        <button onClick={() => setReplicateFile(selectedFile)} className="py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium flex items-center justify-center gap-1"><CopyCheck size={14} /> Реплиц.</button>
                        <button onClick={() => { setShareFile(selectedFile); setShareResult(''); }} className="py-2 rounded-xl border border-zinc-700 hover:bg-zinc-800 text-xs font-medium flex items-center justify-center gap-1"><Share2 size={14} /> Ссылка</button>
                      </div>
                      <button
                        onClick={() => { repairTargetIdRef.current = selectedFile.id; repairInputRef.current?.click(); }}
                        className={`w-full py-2 rounded-xl border text-xs font-medium flex items-center justify-center gap-1.5 ${
                          Number(selectedFile.single_chunks || 0) > 0
                            ? 'border-amber-500/40 bg-amber-500/10 hover:bg-amber-500/20 text-amber-300'
                            : 'border-zinc-700 hover:bg-zinc-800 text-zinc-300'
                        }`}
                      >
                        <RefreshCw size={13} /> Починить чанки с ПК
                      </button>
                      <button onClick={() => openMoveModal([selectedFile.id])} className="w-full py-2 rounded-xl border border-zinc-700 hover:bg-zinc-800 text-xs font-medium flex items-center justify-center gap-1.5"><FolderInput size={14} /> Переместить в…</button>
                      <div className="pt-2 border-t border-zinc-800/80 grid grid-cols-2 gap-2">
                        <button onClick={() => deleteFile(selectedFile.id, false)} className="py-2 rounded-xl border border-zinc-700 hover:bg-zinc-800 text-zinc-300 text-xs font-medium flex items-center justify-center gap-1"><Trash2 size={13} /> В корзину</button>
                        <button onClick={() => deleteFile(selectedFile.id, true)} className="py-2 rounded-xl bg-red-500/15 hover:bg-red-500/25 text-red-400 text-xs font-medium flex items-center justify-center gap-1"><Trash2 size={13} /> Навсегда</button>
                      </div>
                    </>
                  )}
                </div>
              </aside>
            </>
          )}
        </div>
      </div>

      {contextMenu && (
        <div
          style={{ left: Math.min(window.innerWidth - 200, contextMenu.x), top: Math.min(window.innerHeight - 280, contextMenu.y) }}
          className="fixed z-50 w-48 bg-zinc-900 border border-zinc-700 rounded-xl shadow-2xl p-1.5 text-xs text-zinc-200 space-y-0.5"
          onClick={(e) => e.stopPropagation()}
        >
          <button onClick={() => { openFile(contextMenu.file); setContextMenu(null); }} className="w-full text-left px-2.5 py-1.5 rounded-lg hover:bg-zinc-800 flex items-center gap-2"><Eye size={13} /> Открыть</button>
          {tab === 'files' && (
            <>
              <button onClick={() => { setSelectedFile(contextMenu.file); setContextMenu(null); window.setTimeout(() => { metaNameRef.current?.focus(); metaNameRef.current?.select(); }, 50); }} className="w-full text-left px-2.5 py-1.5 rounded-lg hover:bg-zinc-800 flex items-center gap-2"><Pencil size={13} /> Переименовать / Теги</button>
              <button onClick={() => { const ids = selectedIds.includes(contextMenu.file.id) ? selectedIds : [contextMenu.file.id]; openMoveModal(ids); setContextMenu(null); }} className="w-full text-left px-2.5 py-1.5 rounded-lg hover:bg-zinc-800 flex items-center gap-2"><FolderInput size={13} /> Переместить в…</button>
              {contextMenu.file.type === 'file' && (
                <>
                  <button onClick={() => { setReplicateFile(contextMenu.file); setContextMenu(null); }} className="w-full text-left px-2.5 py-1.5 rounded-lg hover:bg-zinc-800 flex items-center gap-2"><CopyCheck size={13} /> Реплицировать</button>
                  <button onClick={() => { repairTargetIdRef.current = contextMenu.file.id; setContextMenu(null); repairInputRef.current?.click(); }} className="w-full text-left px-2.5 py-1.5 rounded-lg hover:bg-zinc-800 flex items-center gap-2 text-amber-300"><RefreshCw size={13} /> Починить с ПК</button>
                  <button onClick={() => { startDownload(contextMenu.file); setContextMenu(null); }} className="w-full text-left px-2.5 py-1.5 rounded-lg hover:bg-zinc-800 flex items-center gap-2"><Download size={13} /> Скачать</button>
                  <button onClick={() => { setShareFile(contextMenu.file); setShareResult(''); setContextMenu(null); }} className="w-full text-left px-2.5 py-1.5 rounded-lg hover:bg-zinc-800 flex items-center gap-2"><Share2 size={13} /> Поделиться</button>
                </>
              )}
              <div className="my-1 border-t border-zinc-800" />
              <button onClick={() => { deleteFile(contextMenu.file.id, false); setContextMenu(null); }} className="w-full text-left px-2.5 py-1.5 rounded-lg hover:bg-red-500/15 text-red-400 flex items-center gap-2"><Trash2 size={13} /> В корзину</button>
            </>
          )}
        </div>
      )}

      {moveModal && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-zinc-900 border border-zinc-800 rounded-2xl p-5 space-y-3 text-white">
            <div className="flex justify-between items-center">
              <h3 className="font-semibold text-sm flex items-center gap-2"><FolderInput size={16} className="text-blue-400" /> Переместить ({moveModal.ids.length} об.)</h3>
              <button onClick={() => setMoveModal(null)}><X size={18} /></button>
            </div>
            <div className="max-h-72 overflow-y-auto space-y-1 border border-zinc-800 rounded-xl p-2 bg-zinc-950/60">
              <button
                onClick={() => setMoveModal({ ...moveModal, targetId: null })}
                className={`w-full text-left px-3 py-2 rounded-lg text-xs flex items-center gap-2 ${moveModal.targetId === null ? 'bg-blue-600 text-white' : 'hover:bg-zinc-800 text-zinc-200'}`}
              >
                <HardDrive size={14} /> Мой диск (корень)
              </button>
              {moveModal.loading ? (
                <div className="text-xs text-zinc-400 text-center py-6">Загрузка папок...</div>
              ) : (
                moveModal.folders
                  .filter((fld) => !moveModal.ids.includes(fld.id))
                  .map((fld) => (
                    <button
                      key={fld.id}
                      onClick={() => setMoveModal({ ...moveModal, targetId: fld.id })}
                      className={`w-full text-left px-3 py-2 rounded-lg text-xs flex items-center gap-2 ${moveModal.targetId === fld.id ? 'bg-blue-600 text-white' : 'hover:bg-zinc-800 text-zinc-200'}`}
                    >
                      <Folder size={14} className={moveModal.targetId === fld.id ? 'text-white' : 'text-blue-400'} />
                      <span className="truncate">{fld.name}</span>
                    </button>
                  ))
              )}
            </div>
            <button onClick={() => moveNodes(moveModal.ids, moveModal.targetId)} className="w-full py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-xs font-medium">
              Переместить сюда
            </button>
          </div>
        </div>
      )}

      {bulkTagModal && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <form onSubmit={async (e) => {
            e.preventDefault();
            await api('/api/nodes/bulk-tags', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ids: bulkTagModal.ids, add: parseTagList(bulkTagModal.addText), remove: parseTagList(bulkTagModal.removeText) }),
            });
            setBulkTagModal(null);
            loadFiles();
          }} className="w-full max-w-md bg-zinc-900 border border-zinc-800 rounded-2xl p-5 space-y-3 text-white text-xs">
            <div className="flex justify-between items-center">
              <h3 className="font-semibold text-sm flex items-center gap-2"><Tag size={15} className="text-indigo-400" /> Массовые теги ({bulkTagModal.ids.length} об.)</h3>
              <button type="button" onClick={() => setBulkTagModal(null)}><X size={18} /></button>
            </div>
            <div>
              <label className="text-zinc-400 block mb-1">Добавить теги (через запятую)</label>
              <input value={bulkTagModal.addText} onChange={(e) => setBulkTagModal({ ...bulkTagModal, addText: e.target.value })} placeholder="кино, 2026, избранное" className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800" />
            </div>
            <div>
              <label className="text-zinc-400 block mb-1">Убрать теги (через запятую)</label>
              <input value={bulkTagModal.removeText} onChange={(e) => setBulkTagModal({ ...bulkTagModal, removeText: e.target.value })} placeholder="черновик" className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800" />
            </div>
            <button type="submit" className="w-full py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 font-medium">Применить</button>
          </form>
        </div>
      )}

      <TaskDock
        mode="dock"
        replicationJobs={replicationJobs}
        downloadState={downloadState}
        uploadState={uploadState}
        hasAudioBar={audioIndex !== null}
        onToggleUploadPause={() => {
          if (!uploadState) return;
          uploadCtrl.current.paused = !uploadCtrl.current.paused;
          setUploadState({ ...uploadState, paused: uploadCtrl.current.paused });
        }}
        onCancelUpload={() => { uploadCtrl.current.cancelled = true; }}
        onDismissOrCancelReplication={async (id) => {
          await api(`/api/replications/${id}`, { method: 'DELETE' });
          loadReplications();
        }}
      />

      {replicateFile && <ReplicateModal file={replicateFile} api={api} onStarted={loadReplications} onClose={() => setReplicateFile(null)} />}
      {editingNode && <NodeEditModal node={editingNode} api={api} onSaved={() => { loadNodes(); loadPlugins(); }} onClose={() => setEditingNode(null)} />}

      {previewFile && isVideoFile(previewFile) && (
        <VideoPlayerModal
          file={previewFile}
          playlist={videoFilesInFolder}
          token={token}
          onSelectFile={setPreviewFile}
          onThumbSaved={handleThumbSaved}
          onProgressSaved={handleProgressSaved}
          onClose={() => setPreviewFile(null)}
        />
      )}

      {previewFile && isImageFile(previewFile) && (
        <ImageViewerModal
          file={previewFile}
          images={imageFilesInFolder}
          token={token}
          onSelectFile={setPreviewFile}
          onThumbSaved={handleThumbSaved}
          onClose={() => setPreviewFile(null)}
        />
      )}

      {previewFile && !isVideoFile(previewFile) && !isImageFile(previewFile) && (
        <div
          className="fixed inset-0 z-50 bg-black/85 flex items-center justify-center p-6"
          onClick={(e) => { if (e.target === e.currentTarget) setPreviewFile(null); }}
        >
          <div className="w-full max-w-md bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden p-6 text-center space-y-4 shadow-2xl">
            <div className="flex justify-between items-center text-white text-sm">
              <span className="truncate font-medium">{previewFile.name}</span>
              <button onClick={() => setPreviewFile(null)}><X size={18} /></button>
            </div>
            <div className="py-6 text-zinc-400 text-sm">Встроенный просмотр для этого формата не поддерживается</div>
            <button
              onClick={() => { startDownload(previewFile); setPreviewFile(null); }}
              className="w-full py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium flex items-center justify-center gap-2"
            >
              <Download size={15} /> Скачать ({formatBytes(previewFile.size_bytes)})
            </button>
          </div>
        </div>
      )}

      {audioIndex !== null && audioPlaylist[audioIndex] && <AudioPlayerBar playlist={audioPlaylist} currentIndex={audioIndex} token={token} dark={dark} onSelectIndex={setAudioIndex} onPrefetchTrack={prefetchFile} onClose={() => setAudioIndex(null)} />}

      {nodeFilesModal && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <div className={`w-full max-w-3xl rounded-2xl border overflow-hidden ${dark ? 'bg-zinc-900 border-zinc-800 text-zinc-100' : 'bg-white'}`}>
            <div className="px-5 py-4 border-b border-zinc-800 flex justify-between items-center"><h3 className="font-semibold text-sm">Файлы на «{nodeFilesModal.node.name}»</h3><button onClick={() => setNodeFilesModal(null)}><X size={18} /></button></div>
            <div className="max-h-[65vh] overflow-y-auto p-4">
              {nodeFilesModal.loading ? <div className="py-10 text-center text-sm text-zinc-400">Загрузка...</div>
                : nodeFilesModal.files.length === 0 ? <div className="py-10 text-center text-sm text-zinc-500">Пусто</div>
                : <table className="w-full text-xs text-left"><tbody className="divide-y divide-zinc-800/40">{nodeFilesModal.files.map((f) => (
                  <tr key={f.id}><td className="py-2">{f.name}</td><td className="py-2 font-mono text-blue-400">{f.chunks_on_node} ч. • {formatBytes(f.bytes_on_node)}</td>
                    <td className="py-2 text-right space-x-2"><button onClick={() => startDownload({ ...f, chunks_count: f.total_chunks })} className="text-blue-400"><Download size={14} /></button><button onClick={() => deleteFile(f.id, true)} className="text-red-400"><Trash2 size={14} /></button></td>
                  </tr>
                ))}</tbody></table>}
            </div>
          </div>
        </div>
      )}

      {activePluginModal && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <form onSubmit={submitPluginNode} className="w-full max-w-md bg-zinc-900 border border-zinc-800 rounded-2xl p-6 space-y-3 text-white">
            <div className="flex justify-between items-center"><h3 className="font-semibold">Подключить {activePluginModal.name}</h3><button type="button" onClick={() => setActivePluginModal(null)}><X size={18} /></button></div>
            {nodeError && <div className="text-xs text-red-400 bg-red-500/10 p-2 rounded break-all">{nodeError}</div>}
            <input required placeholder="Название ноды" value={pluginNodeName} onChange={(e) => setPluginNodeName(e.target.value)} className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-sm" />
            {(activePluginModal.fields_json || []).map((f: any) => (
              <div key={f.key} className="text-xs">
                <label className="text-zinc-400 block mb-1">{f.label}</label>
                {f.type === 'select' ? (
                  <select value={pluginNodeValues[f.key] ?? ''} onChange={(e) => setPluginNodeValues({ ...pluginNodeValues, [f.key]: e.target.value })} className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800">
                    {(f.options || []).map((o: any) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                ) : (
                  <input required={f.required} type={f.type === 'password' ? 'password' : f.type === 'number' ? 'number' : 'text'} placeholder={f.placeholder || ''} value={pluginNodeValues[f.key] ?? ''} onChange={(e) => setPluginNodeValues({ ...pluginNodeValues, [f.key]: e.target.value })} className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 font-mono" />
                )}
              </div>
            ))}
            <label className="flex items-center gap-2 text-xs text-zinc-400 cursor-pointer"><input type="checkbox" checked={pluginNodeSkipTest} onChange={(e) => setPluginNodeSkipTest(e.target.checked)} /> Пропустить проверку test()</label>
            <button disabled={pluginNodeBusy} type="submit" className="w-full py-2.5 rounded-xl font-medium text-sm text-white disabled:opacity-50" style={{ backgroundColor: activePluginModal.color || '#8b5cf6' }}>{pluginNodeBusy ? 'Проверка...' : 'Подключить'}</button>
          </form>
        </div>
      )}

      {showTgModal && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <form onSubmit={async (e) => {
            e.preventDefault(); setNodeError(''); setTgBusy(true);
            try {
              if (tgMode !== 'mtproto_user') {
                await api('/api/tg-nodes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: tgMode, name: tgForm.name, chatId: tgForm.chatId, token: tgForm.token, apiId: tgForm.apiId || undefined, apiHash: tgForm.apiHash || undefined }) });
                setShowTgModal(false); setTgAuthStep('form'); loadNodes();
              } else if (tgAuthStep === 'form') {
                const res = await api('/api/tg-accounts/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: tgForm.name, phone: tgForm.phone, chatId: tgForm.chatId || 'me', apiId: tgForm.apiId || undefined, apiHash: tgForm.apiHash || undefined }) });
                setTgAuthId(res.authId); setTgAuthStep('need_code');
              } else {
                const res = await api('/api/tg-accounts/verify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ authId: tgAuthId, code: tgAuthStep === 'need_code' ? tgAuthCode : undefined, password: tgAuthStep === 'need_password' ? tgAuth2fa : undefined }) });
                if (res.status === 'need_password') setTgAuthStep('need_password');
                else if (res.status === 'done') { setShowTgModal(false); setTgAuthStep('form'); loadNodes(); }
              }
            } catch (err: any) { setNodeError(err.message); } finally { setTgBusy(false); }
          }} className="w-full max-w-md bg-zinc-900 border border-zinc-800 rounded-2xl p-6 space-y-3 text-white">
            <div className="flex justify-between"><h3 className="font-semibold">Подключить Telegram</h3><button type="button" onClick={() => { setShowTgModal(false); setTgAuthStep('form'); }}><X size={18} /></button></div>
            {tgAuthStep === 'form' && (
              <div className="grid grid-cols-3 gap-1.5 bg-zinc-950 p-1 rounded-xl text-[11px]">
                <button type="button" onClick={() => setTgMode('mtproto_user')} className={`py-1.5 rounded-lg ${tgMode === 'mtproto_user' ? 'bg-sky-500' : 'text-zinc-400'}`}>Аккаунт</button>
                <button type="button" onClick={() => setTgMode('mtproto_bot')} className={`py-1.5 rounded-lg ${tgMode === 'mtproto_bot' ? 'bg-sky-500' : 'text-zinc-400'}`}>Бот MTProto</button>
                <button type="button" onClick={() => setTgMode('bot_api')} className={`py-1.5 rounded-lg ${tgMode === 'bot_api' ? 'bg-sky-500' : 'text-zinc-400'}`}>Бот HTTP</button>
              </div>
            )}
            {nodeError && <div className="text-xs text-red-400 bg-red-500/10 p-2 rounded">{nodeError}</div>}
            {tgAuthStep === 'form' && (
              <>
                <input required placeholder="Название ноды" value={tgForm.name} onChange={(e) => setTgForm({ ...tgForm, name: e.target.value })} className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-sm" />
                {tgMode === 'mtproto_user' ? (
                  <><input required placeholder="Телефон (+7999...)" value={tgForm.phone} onChange={(e) => setTgForm({ ...tgForm, phone: e.target.value })} className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-sm" /><input required placeholder="Чат (me или -100...)" value={tgForm.chatId} onChange={(e) => setTgForm({ ...tgForm, chatId: e.target.value })} className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-sm" /></>
                ) : (
                  <><input required placeholder="ID канала (-100...)" value={tgForm.chatId} onChange={(e) => setTgForm({ ...tgForm, chatId: e.target.value })} className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-sm" /><input required placeholder="Bot Token" value={tgForm.token} onChange={(e) => setTgForm({ ...tgForm, token: e.target.value })} className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-sm" /></>
                )}
              </>
            )}
            {tgAuthStep === 'need_code' && <input required autoFocus placeholder="Код из Telegram" value={tgAuthCode} onChange={(e) => setTgAuthCode(e.target.value)} className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-sky-500 font-mono text-sm" />}
            {tgAuthStep === 'need_password' && <input required autoFocus type="password" placeholder="Пароль 2FA" value={tgAuth2fa} onChange={(e) => setTgAuth2fa(e.target.value)} className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-sky-500 text-sm" />}
            <button disabled={tgBusy} type="submit" className="w-full py-2.5 rounded-xl bg-sky-500 text-sm font-medium">{tgBusy ? 'Подключение...' : 'Продолжить'}</button>
          </form>
        </div>
      )}

      {shareFile && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <form onSubmit={async (e) => {
            e.preventDefault(); const fd = new FormData(e.currentTarget);
            const d = await api(`/api/files/${shareFile.id}/share`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: fd.get('password') || undefined, hours: fd.get('hours') || undefined, maxDownloads: fd.get('maxDownloads') || undefined }) });
            setShareResult(`${window.location.origin}${d.shareUrl}`);
          }} className="w-full max-w-md bg-zinc-900 border border-zinc-800 rounded-2xl p-6 space-y-3 text-white">
            <div className="flex justify-between"><h3 className="font-semibold text-sm">Поделиться: {shareFile.name}</h3><button type="button" onClick={() => setShareFile(null)}><X size={18} /></button></div>
            {shareResult ? (
              <div className="p-3 rounded-lg bg-zinc-950 border border-zinc-800 flex justify-between gap-2 text-xs font-mono"><span className="truncate">{shareResult}</span><button type="button" onClick={() => navigator.clipboard.writeText(shareResult)}><Copy size={15} /></button></div>
            ) : (
              <>
                <input name="password" type="password" placeholder="Пароль (необяз.)" className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-sm" />
                <div className="grid grid-cols-2 gap-2">
                  <input name="hours" type="number" placeholder="Часов (TTL)" className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-sm" />
                  <input name="maxDownloads" type="number" placeholder="Лимит скач." className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-sm" />
                </div>
                <button type="submit" className="w-full py-2.5 rounded-xl bg-blue-600 text-sm font-medium">Создать ссылку</button>
              </>
            )}
          </form>
        </div>
      )}
    </div>
  );
}

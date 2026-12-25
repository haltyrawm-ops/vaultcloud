import React, { useEffect, useState } from 'react';
import {
  RefreshCw, HardDrive, Layers, Upload, Download, Zap, Trash2,
  AlertTriangle, CheckCircle2, FileVideo, Music, Image as ImageIcon,
  FileArchive, FileText, File, Server,
} from 'lucide-react';
import { formatBytes } from '../utils';

export default function AnalyticsTab({
  dark,
  data,
  onRefresh,
}: {
  dark: boolean;
  data: any;
  onRefresh: () => Promise<void> | void;
}) {
  const [live, setLive] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => { onRefresh(); }, 5000);
    return () => clearInterval(t);
  }, [live, onRefresh]);

  const manualRefresh = async () => {
    setBusy(true);
    try { await onRefresh(); } finally { setBusy(false); }
  };

  const cardCls = `p-4 rounded-2xl border ${dark ? 'bg-[#151519] border-zinc-800/80' : 'bg-white border-slate-200'}`;

  const cats = [
    { key: 'video', label: 'Видео', icon: FileVideo, color: '#a855f7', ...(data.categories?.video || { bytes: 0, count: 0 }) },
    { key: 'audio', label: 'Аудио', icon: Music, color: '#ec4899', ...(data.categories?.audio || { bytes: 0, count: 0 }) },
    { key: 'image', label: 'Фото', icon: ImageIcon, color: '#10b981', ...(data.categories?.image || { bytes: 0, count: 0 }) },
    { key: 'archive', label: 'Архивы', icon: FileArchive, color: '#f59e0b', ...(data.categories?.archive || { bytes: 0, count: 0 }) },
    { key: 'doc', label: 'Документы', icon: FileText, color: '#0ea5e9', ...(data.categories?.doc || { bytes: 0, count: 0 }) },
    { key: 'other', label: 'Прочее', icon: File, color: '#71717a', ...(data.categories?.other || { bytes: 0, count: 0 }) },
  ];

  // Заполняем последние 7 дней (даже если в какой-то день событий не было)
  const dailyMap = new Map<string, { uploadBytes: number; downloadBytes: number }>(
    (data.daily || []).map((d: any) => [d.day, d])
  );
  const days7: Array<{ label: string; uploadBytes: number; downloadBytes: number }> = [];
  for (let i = 6; i >= 0; i--) {
    const dt = new Date(Date.now() - i * 86400_000);
    const key = dt.toISOString().slice(0, 10);
    const found = dailyMap.get(key);
    days7.push({
      label: dt.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' }),
      uploadBytes: found?.uploadBytes || 0,
      downloadBytes: found?.downloadBytes || 0,
    });
  }
  const maxDayBytes = Math.max(1, ...days7.flatMap((d) => [d.uploadBytes, d.downloadBytes]));
  const totalPhysical = Math.max(1, data.physicalCloudBytes || 0);
  const totalLogical = Math.max(1, data.totalBytes || 0);

  return (
    <div className="space-y-5 pb-12">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold flex items-center gap-2">
            Аналитика кластера
            {live && <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 font-semibold">LIVE 5с</span>}
          </h2>
          <p className="text-xs text-zinc-400">Объём, резервирование, скорость нод в реальном времени и трафик за 7 дней</p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => setLive(!live)}
            className={`px-3 py-1.5 rounded-xl border text-xs font-medium ${live ? 'border-emerald-500/40 text-emerald-400 bg-emerald-500/10' : 'border-zinc-700 text-zinc-400'}`}
          >
            Авто (5с): {live ? 'Вкл' : 'Выкл'}
          </button>
          <button onClick={manualRefresh} className="p-2 rounded-xl border border-zinc-800 hover:bg-zinc-800">
            <RefreshCw size={15} className={busy ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5">
        <div className={cardCls}>
          <div className="flex items-center justify-between text-xs text-zinc-400 mb-1.5">
            <span>Мои файлы (логический)</span>
            <HardDrive size={15} className="text-blue-400" />
          </div>
          <div className="text-2xl font-bold font-mono">{formatBytes(data.totalBytes)}</div>
          <div className="text-[11px] text-zinc-400 mt-1 font-mono">
            {data.totalFiles} ф. • {data.totalFolders} папок • средн. {formatBytes(data.avgFileSize)}
          </div>
        </div>

        <div className={cardCls}>
          <div className="flex items-center justify-between text-xs text-zinc-400 mb-1.5">
            <span>В облаках (с зеркалами)</span>
            <Layers size={15} className="text-indigo-400" />
          </div>
          <div className="text-2xl font-bold font-mono flex items-baseline gap-2">
            {formatBytes(data.physicalCloudBytes)}
            <span className="text-xs px-1.5 py-0.5 rounded bg-indigo-500/15 text-indigo-400">x{data.redundancyFactor}</span>
          </div>
          <div className="text-[11px] text-zinc-400 mt-1 font-mono">
            {data.totalChunks} чанков • {(data.services || []).reduce((s: number, x: any) => s + x.activeNodesCount, 0)} активных нод
          </div>
        </div>

        <div className={cardCls}>
          <div className="flex items-center justify-between text-xs text-zinc-400 mb-1.5">
            <span>Upload / Download (всего)</span>
            <Upload size={15} className="text-emerald-400" />
          </div>
          <div className="text-lg font-bold font-mono flex items-center gap-2">
            <span className="text-blue-400">↑ {formatBytes(data.traffic?.uploadBytes)}</span>
            <span className="text-zinc-600">/</span>
            <span className="text-emerald-400">↓ {formatBytes(data.traffic?.downloadBytes)}</span>
          </div>
          <div className="text-[11px] text-zinc-400 mt-1.5 font-mono">
            За 24ч: ↑ {formatBytes(data.traffic?.upload24h)} • ↓ {formatBytes(data.traffic?.download24h)}
          </div>
        </div>

        <div className={cardCls}>
          <div className="flex items-center justify-between text-xs text-zinc-400 mb-1.5">
            <span>Redis Кэш и RAM</span>
            <Zap size={15} className="text-amber-400" />
          </div>
          <div className="text-2xl font-bold font-mono">{data.system?.redisMemory || '—'}</div>
          <div className="text-[11px] text-zinc-400 mt-1 font-mono">
            Попаданий в кэш (24ч): {data.system?.cacheHits24h || 0}
          </div>
        </div>

        <div className={cardCls}>
          <div className="flex items-center justify-between text-xs text-zinc-400 mb-1.5">
            <span>Корзина</span>
            <Trash2 size={15} className="text-rose-400" />
          </div>
          <div className="text-2xl font-bold font-mono">{formatBytes(data.trashBytes)}</div>
          <div className="text-[11px] text-zinc-400 mt-1 font-mono">
            {data.trashFiles} удалённых файлов (ожидают очистки)
          </div>
        </div>

        <div className={cardCls}>
          <div className="flex items-center justify-between text-xs text-zinc-400 mb-1.5">
            <span>Здоровье (24ч) и процессы</span>
            <Download size={15} className="text-sky-400" />
          </div>
          <div className="text-lg font-bold font-mono flex items-center gap-3">
            <span className={data.system?.errors24h ? 'text-red-400' : 'text-emerald-400'}>
              {data.system?.errors24h || 0} ош.
            </span>
            <span className="text-amber-400">{data.system?.warns24h || 0} warn</span>
          </div>
          <div className="text-[11px] text-zinc-400 mt-1.5 font-mono">
            В работе: {data.system?.activeReplications || 0} репл. • {data.system?.activeDownloads || 0} сборок
          </div>
        </div>
      </div>

      {/* 7-day Traffic Chart + Types */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className={cardCls}>
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-sm font-semibold">Трафик за 7 дней</h3>
            <div className="flex items-center gap-3 text-[11px] text-zinc-400">
              <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-sm bg-blue-500 inline-block" /> Upload</span>
              <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-sm bg-emerald-500 inline-block" /> Download</span>
            </div>
          </div>
          <div className="h-44 flex items-end gap-2 pt-4">
            {days7.map((d) => {
              const upH = Math.max(d.uploadBytes > 0 ? 6 : 2, Math.round((d.uploadBytes / maxDayBytes) * 100));
              const dnH = Math.max(d.downloadBytes > 0 ? 6 : 2, Math.round((d.downloadBytes / maxDayBytes) * 100));
              return (
                <div key={d.day} className="flex-1 h-full flex flex-col items-center justify-end gap-1.5 group">
                  <div className="w-full flex-1 flex items-end justify-center gap-1">
                    <div
                      title={`Upload: ${formatBytes(d.uploadBytes)}`}
                      className="w-3 sm:w-4 rounded-t bg-blue-500/85 hover:bg-blue-400 transition-all"
                      style={{ height: `${upH}%` }}
                    />
                    <div
                      title={`Download: ${formatBytes(d.downloadBytes)}`}
                      className="w-3 sm:w-4 rounded-t bg-emerald-500/85 hover:bg-emerald-400 transition-all"
                      style={{ height: `${dnH}%` }}
                    />
                  </div>
                  <span className="text-[10px] font-mono text-zinc-500">{d.label}</span>
                </div>
              );
            })}
          </div>
        </div>

        <div className={cardCls}>
          <h3 className="text-sm font-semibold mb-4">Типы файлов</h3>
          <div className="space-y-3">
            {cats.map((c) => {
              const pct = Math.round((c.bytes / totalLogical) * 100);
              return (
                <div key={c.key} className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="flex items-center gap-2">
                      <c.icon size={14} style={{ color: c.color }} />
                      <span>{c.label}</span>
                      <span className="text-zinc-500 font-mono">({c.count})</span>
                    </span>
                    <span className="font-mono text-zinc-300">{formatBytes(c.bytes)} <span className="text-zinc-500">({pct}%)</span></span>
                  </div>
                  <div className="h-1.5 rounded-full bg-zinc-800/80 overflow-hidden">
                    <div className="h-full rounded-full transition-all" style={{ width: `${pct}%`, backgroundColor: c.color }} />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Distribution by Service & Top Files */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className={cardCls}>
          <h3 className="text-sm font-semibold mb-4">Объём по сервисам</h3>
          <div className="space-y-3">
            {(data.services || []).map((s: any) => {
              const pct = Math.round((s.bytes / totalPhysical) * 100);
              return (
                <div key={s.slug} className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <div className="flex items-center gap-2">
                      <span className="px-1.5 py-0.5 rounded text-[10px] font-bold text-white" style={{ backgroundColor: s.color }}>{s.badge}</span>
                      <span className="font-medium">{s.name}</span>
                      <span className="text-[11px] text-zinc-500 font-mono">{s.chunksCount} ч. • {s.activeNodesCount}/{s.nodesCount} нод</span>
                    </div>
                    <span className="font-mono">{formatBytes(s.bytes)} <span className="text-zinc-500">({pct}%)</span></span>
                  </div>
                  <div className="h-1.5 rounded-full bg-zinc-800/80 overflow-hidden">
                    <div className="h-full rounded-full" style={{ width: `${pct}%`, backgroundColor: s.color }} />
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className={cardCls}>
          <h3 className="text-sm font-semibold mb-4">Топ-5 самых крупных файлов</h3>
          <div className="space-y-2.5">
            {(data.topFiles || []).length === 0 ? (
              <div className="text-xs text-zinc-500 py-6 text-center">Нет файлов</div>
            ) : (data.topFiles || []).map((f: any, idx: number) => (
              <div key={f.id} className="flex items-center justify-between gap-3 p-2.5 rounded-xl bg-zinc-950/60 border border-zinc-800/70 text-xs">
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="w-5 h-5 rounded-md bg-zinc-800 text-zinc-400 flex items-center justify-center font-mono text-[10px] shrink-0">{idx + 1}</span>
                  <span className="truncate font-medium">{f.name}</span>
                </div>
                <div className="flex items-center gap-2 shrink-0 font-mono">
                  <span className="px-1.5 py-0.5 rounded bg-indigo-500/15 text-indigo-400 text-[10px]">{f.mirrorsCount} зерк.</span>
                  <span>{formatBytes(f.sizeBytes)}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Live Node Speeds & Load */}
      <div className={cardCls}>
        <h3 className="text-sm font-semibold mb-3 flex items-center gap-2">
          <Server size={15} className="text-sky-400" /> Живая скорость и нагрузка нод
        </h3>
        <div className="overflow-x-auto">
          <table className="w-full text-xs text-left">
            <thead className="text-zinc-400 border-b border-zinc-800">
              <tr>
                <th className="py-2 pr-3">Нода</th>
                <th className="py-2 px-3">Статус</th>
                <th className="py-2 px-3">Скорость чтения (EWMA)</th>
                <th className="py-2 px-3">Активных потоков</th>
                <th className="py-2 pl-3 text-right">Хранится</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800/40 font-mono">
              {(data.nodes || []).map((n: any) => (
                <tr key={n.id} className="hover:bg-zinc-800/20">
                  <td className="py-2.5 pr-3 font-sans font-medium flex items-center gap-2">
                    <span className="px-1.5 py-0.5 rounded text-[10px] font-bold text-white" style={{ backgroundColor: n.color }}>{n.badge}</span>
                    <span>{n.name}</span>
                  </td>
                  <td className="py-2.5 px-3 font-sans">
                    {n.status === 'online' ? (
                      <span className="text-emerald-400 flex items-center gap-1"><CheckCircle2 size={12} /> Online</span>
                    ) : n.status === 'disabled' ? (
                      <span className="text-zinc-500">На паузе</span>
                    ) : (
                      <span className="text-amber-400 flex items-center gap-1"><AlertTriangle size={12} /> Cooldown</span>
                    )}
                  </td>
                  <td className="py-2.5 px-3 text-sky-400">
                    {n.speedMbps > 0 ? `${n.speedMbps} МБ/с` : '— (ещё не качали)'}
                  </td>
                  <td className="py-2.5 px-3">{n.inFlight}</td>
                  <td className="py-2.5 pl-3 text-right">{formatBytes(n.totalBytes)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
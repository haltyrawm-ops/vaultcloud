import React, { useEffect, useState } from 'react';
import { CopyCheck, X } from 'lucide-react';
import { formatBytes } from '../utils';

export default function ReplicateModal({
  file, api, onStarted, onClose,
}: {
  file: any;
  api: (path: string, opts?: RequestInit) => Promise<any>;
  onStarted: () => void;
  onClose: () => void;
}) {
  const [services, setServices] = useState<any[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [concurrency, setConcurrency] = useState(2);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const existingSlugs = new Set<string>([
    ...(file.has_tg ? ['tg'] : []),
    ...((file.plugin_badges || []).map((b: any) => String(b.slug))),
  ]);

  useEffect(() => {
    api('/api/services')
      .then((list: any[]) => {
        const ready = list.filter((s) => s.is_enabled && s.active_nodes_count > 0);
        setServices(ready);
        const missing = ready.filter((s) => !existingSlugs.has(s.slug)).map((s) => s.key);
        setSelected(missing.length ? missing : ready[0] ? [ready[0].key] : []);
      })
      .catch((e) => setErr(e.message));
  }, [api]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggleKey = (key: string) => {
    setSelected((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected.length) return;
    setErr('');
    setBusy(true);
    try {
      await Promise.all(
        selected.map((target) =>
          api(`/api/files/${file.id}/replicate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ target, concurrency }),
          })
        )
      );
      onStarted();
      onClose();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
      <form onSubmit={submit} className="w-full max-w-md bg-zinc-900 border border-zinc-800 rounded-2xl p-6 space-y-4 text-white">
        <div className="flex justify-between items-center">
          <div className="flex items-center gap-2">
            <CopyCheck size={18} className="text-indigo-400" />
            <h3 className="font-semibold text-sm">Репликация файла в сервисы</h3>
          </div>
          <button type="button" onClick={onClose}><X size={18} /></button>
        </div>

        <div className="p-3 rounded-xl bg-zinc-950 border border-zinc-800 text-xs space-y-1">
          <div className="font-medium truncate">{file.name}</div>
          <div className="text-zinc-400 font-mono">{formatBytes(file.size_bytes)} • {file.chunks_count} ч.</div>
        </div>

        {err && <div className="text-xs text-red-400 bg-red-500/10 p-2.5 rounded-lg">{err}</div>}

        <div className="space-y-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <label className="text-zinc-400">Куда реплицировать</label>
            <div className="flex gap-1.5 text-[11px]">
              <button
                type="button"
                onClick={() => setSelected(services.filter((s) => !existingSlugs.has(s.slug)).map((s) => s.key))}
                className="px-2 py-0.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-200"
              >
                Недостающие
              </button>
              <button
                type="button"
                onClick={() => setSelected(services.map((s) => s.key))}
                className="px-2 py-0.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-200"
              >
                Все
              </button>
              <button
                type="button"
                onClick={() => setSelected([])}
                className="px-2 py-0.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-400"
              >
                Сбросить
              </button>
            </div>
          </div>

          {services.length === 0 ? (
            <div className="text-zinc-500 py-2">Нет активных сервисов с включёнными нодами.</div>
          ) : (
            <div className="space-y-1.5 max-h-56 overflow-y-auto pr-1">
              {services.map((s) => {
                const already = existingSlugs.has(s.slug);
                const checked = selected.includes(s.key);
                return (
                  <label
                    key={s.key}
                    className={`flex items-center justify-between p-2.5 rounded-xl border cursor-pointer transition ${
                      checked ? 'border-indigo-500 bg-indigo-500/10' : 'border-zinc-800 bg-zinc-950/60 hover:border-zinc-700'
                    }`}
                  >
                    <div className="flex items-center gap-2.5">
                      <input type="checkbox" checked={checked} onChange={() => toggleKey(s.key)} className="accent-indigo-500" />
                      <span className="px-1.5 py-0.5 rounded text-[10px] font-bold text-white" style={{ backgroundColor: s.color || '#8b5cf6' }}>
                        {s.badge}
                      </span>
                      <span className="font-medium">{s.name}</span>
                    </div>
                    <span className="text-[11px] font-mono text-zinc-400">
                      {already ? 'уже есть (докачает пропуски)' : `${s.active_nodes_count} нод`}
                    </span>
                  </label>
                );
              })}
            </div>
          )}
        </div>

        <div className="text-xs">
          <label className="text-zinc-400 block mb-1">Потоков на каждый сервис (1–4)</label>
          <input
            type="number" min={1} max={4} value={concurrency}
            onChange={(e) => setConcurrency(Number(e.target.value))}
            className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 font-mono"
          />
        </div>

        <button
          disabled={busy || selected.length === 0}
          type="submit"
          className="w-full py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-xs font-medium"
        >
          {busy ? 'Запуск...' : `Запустить репликацию (${selected.length})`}
        </button>
      </form>
    </div>
  );
}
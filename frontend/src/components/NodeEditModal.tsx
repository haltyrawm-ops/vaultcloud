import React, { useEffect, useState } from 'react';
import { X, Save, RefreshCw, AlertTriangle, CheckCircle2 } from 'lucide-react';

export default function NodeEditModal({
  node, api, onSaved, onClose,
}: {
  node: any;
  api: (path: string, opts?: RequestInit) => Promise<any>;
  onSaved: () => void;
  onClose: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [verifyOnSave, setVerifyOnSave] = useState(true);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [data, setData] = useState<any>(null);
  const [overrides, setOverrides] = useState({
    throttle_ms: '', cooldown_sec: '', max_retries: '', timeout_sec: '', max_chunk_mb: '',
  });

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const res = await api(`/api/nodes/${node.provider}/${node.id}`);
        if (!alive) return;
        setData({ ...res, token: '' });
        const s = res.settings_json || {};
        setOverrides({
          throttle_ms: s.throttle_ms ?? '',
          cooldown_sec: s.cooldown_sec ?? '',
          max_retries: s.max_retries ?? '',
          timeout_sec: s.timeout_sec ?? '',
          max_chunk_mb: s.max_chunk_mb ?? '',
        });
      } catch (e: any) {
        if (alive) setMsg({ ok: false, text: e.message });
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, [node, api]);

  const runTest = async () => {
    setTesting(true); setMsg(null);
    try {
      const res = await api(`/api/nodes/${node.provider}/${node.id}/test`, { method: 'POST' });
      setMsg({ ok: true, text: `OK (${res.durationMs} мс): ${JSON.stringify(res.details)}` });
    } catch (e: any) {
      setMsg({ ok: false, text: e.message });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!data) return;
    setSaving(true); setMsg(null);
    try {
      const settings_json: Record<string, any> = {};
      for (const [k, v] of Object.entries(overrides)) {
        if (String(v).trim() !== '') settings_json[k] = Number(v);
      }
      await api(`/api/nodes/${node.provider}/${node.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...data, settings_json, verify: verifyOnSave }),
      });
      onSaved();
      onClose();
    } catch (e: any) {
      setMsg({ ok: false, text: e.message });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
      <form onSubmit={handleSave} className="w-full max-w-xl max-h-[90vh] overflow-y-auto bg-zinc-900 border border-zinc-800 rounded-2xl p-6 space-y-4 text-white">
        <div className="flex justify-between items-center">
          <div>
            <h3 className="font-semibold text-base">Редактировать ноду «{node.name}»</h3>
            <p className="text-[11px] text-zinc-400 font-mono">provider: {node.provider}{node.plugin_slug ? ` (${node.plugin_slug})` : ''}</p>
          </div>
          <button type="button" onClick={onClose}><X size={18} /></button>
        </div>

        {loading ? (
          <div className="py-10 text-center text-sm text-zinc-400">Загрузка параметров...</div>
        ) : data && (
          <>
            {msg && (
              <div className={`text-xs p-2.5 rounded-lg flex items-start gap-2 break-all ${msg.ok ? 'bg-emerald-500/15 text-emerald-300' : 'bg-red-500/15 text-red-300'}`}>
                {msg.ok ? <CheckCircle2 size={14} className="shrink-0 mt-0.5" /> : <AlertTriangle size={14} className="shrink-0 mt-0.5" />}
                <span>{msg.text}</span>
              </div>
            )}

            <div className="space-y-3 text-xs">
              <div>
                <label className="text-zinc-400 block mb-1">Название ноды</label>
                <input required value={data.name || ''} onChange={(e) => setData({ ...data, name: e.target.value })}
                  className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-sm" />
              </div>

              {node.provider === 'mx' && (
                <>
                  <div>
                    <label className="text-zinc-400 block mb-1">Homeserver</label>
                    <input required value={data.homeserver || ''} onChange={(e) => setData({ ...data, homeserver: e.target.value })}
                      className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 font-mono" />
                  </div>
                  <div>
                    <label className="text-zinc-400 block mb-1">Room ID</label>
                    <input required value={data.room_id || ''} onChange={(e) => setData({ ...data, room_id: e.target.value })}
                      className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 font-mono" />
                  </div>
                  <div>
                    <label className="text-zinc-400 block mb-1">Новый Access Token (оставь пустым, чтобы сохранить текущий)</label>
                    <input type="password" placeholder={data.has_token ? '•••••••• (сохранён, оставь пустым)' : 'syt_...'}
                      value={data.token || ''} onChange={(e) => setData({ ...data, token: e.target.value })}
                      className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 font-mono" />
                  </div>
                </>
              )}

              {node.provider === 'st' && (
                <>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="text-zinc-400 block mb-1">API URL</label>
                      <input required value={data.api_url || ''} onChange={(e) => setData({ ...data, api_url: e.target.value })}
                        className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 font-mono" />
                    </div>
                    <div>
                      <label className="text-zinc-400 block mb-1">Autumn CDN URL</label>
                      <input value={data.autumn_url || ''} onChange={(e) => setData({ ...data, autumn_url: e.target.value })}
                        className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 font-mono" />
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="text-zinc-400 block mb-1">Тип токена</label>
                      <select value={data.token_type || 'bot'} onChange={(e) => setData({ ...data, token_type: e.target.value })}
                        className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800">
                        <option value="bot">Bot Token</option>
                        <option value="session">Session Token</option>
                      </select>
                    </div>
                    <div>
                      <label className="text-zinc-400 block mb-1">Channel ID</label>
                      <input required value={data.channel_id || ''} onChange={(e) => setData({ ...data, channel_id: e.target.value })}
                        className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 font-mono" />
                    </div>
                  </div>
                  <div>
                    <label className="text-zinc-400 block mb-1">Новый токен (пусто = не менять)</label>
                    <input type="password" placeholder="••••••••" value={data.token || ''} onChange={(e) => setData({ ...data, token: e.target.value })}
                      className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 font-mono" />
                  </div>
                </>
              )}

              {node.provider === 'vk' && (
                <>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="text-zinc-400 block mb-1">Group ID (0 = user token)</label>
                      <input type="number" value={data.group_id ?? 0} onChange={(e) => setData({ ...data, group_id: Number(e.target.value) })}
                        className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 font-mono" />
                    </div>
                    <div>
                      <label className="text-zinc-400 block mb-1">Peer / User ID</label>
                      <input type="number" value={data.peer_id ?? 0} onChange={(e) => setData({ ...data, peer_id: Number(e.target.value) })}
                        className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 font-mono" />
                    </div>
                  </div>
                  <div>
                    <label className="text-zinc-400 block mb-1">Новый Access Token (пусто = не менять)</label>
                    <input type="password" placeholder="vk1.a..." value={data.token || ''} onChange={(e) => setData({ ...data, token: e.target.value })}
                      className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 font-mono" />
                  </div>
                </>
              )}

              {node.provider === 'tg' && (
                <>
                  <div>
                    <label className="text-zinc-400 block mb-1">Chat ID (me или -100...)</label>
                    <input required value={data.chat_id || ''} onChange={(e) => setData({ ...data, chat_id: e.target.value })}
                      className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 font-mono" />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="text-zinc-400 block mb-1">API ID override</label>
                      <input type="number" value={data.api_id_override || ''} onChange={(e) => setData({ ...data, api_id_override: e.target.value })}
                        className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 font-mono" />
                    </div>
                    <div>
                      <label className="text-zinc-400 block mb-1">API Hash override</label>
                      <input value={data.api_hash_override || ''} onChange={(e) => setData({ ...data, api_hash_override: e.target.value })}
                        className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 font-mono" />
                    </div>
                  </div>
                  <div>
                    <label className="text-zinc-400 block mb-1">Новый Bot Token (для bot_api/mtproto_bot, пусто = не менять)</label>
                    <input type="password" placeholder="••••••••" value={data.token || ''} onChange={(e) => setData({ ...data, token: e.target.value })}
                      className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 font-mono" />
                  </div>
                </>
              )}

              {node.provider === 'plugin' && (data.fields_json || []).map((f: any) => (
                <div key={f.key}>
                  <label className="text-zinc-400 block mb-1">
                    {f.label} {f.type === 'password' && <span className="text-zinc-500">(пусто = оставить текущий)</span>}
                  </label>
                  {f.type === 'select' ? (
                    <select value={data.config?.[f.key] ?? ''} onChange={(e) => setData({ ...data, config: { ...data.config, [f.key]: e.target.value } })}
                      className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800">
                      {(f.options || []).map((o: any) => <option key={o.value} value={o.value}>{o.label}</option>)}
                    </select>
                  ) : (
                    <input
                      type={f.type === 'password' ? 'password' : f.type === 'number' ? 'number' : 'text'}
                      placeholder={f.type === 'password' ? '••••••••' : f.placeholder || ''}
                      value={data.config?.[f.key] ?? ''}
                      onChange={(e) => setData({ ...data, config: { ...data.config, [f.key]: e.target.value } })}
                      className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 font-mono"
                    />
                  )}
                </div>
              ))}

              <div className="pt-3 border-t border-zinc-800">
                <div className="font-semibold text-zinc-300 mb-2">Личные лимиты и паузы для этой ноды <span className="text-zinc-500 font-normal">(пусто = из профиля сервиса)</span></div>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {[
                    { k: 'throttle_ms', label: 'Пауза (мс)' },
                    { k: 'cooldown_sec', label: 'Cooldown (сек)' },
                    { k: 'max_retries', label: 'Повторы (Retry)' },
                    { k: 'timeout_sec', label: 'Таймаут (сек)' },
                    { k: 'max_chunk_mb', label: 'Макс. чанк (МБ)' },
                  ].map((field) => (
                    <div key={field.k}>
                      <label className="text-zinc-500 block mb-1">{field.label}</label>
                      <input type="number" placeholder="по умолч." value={(overrides as any)[field.k]}
                        onChange={(e) => setOverrides({ ...overrides, [field.k]: e.target.value })}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-zinc-950 border border-zinc-800 font-mono" />
                    </div>
                  ))}
                </div>
              </div>

              <div className="flex flex-wrap gap-5 pt-2">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={Boolean(data.is_active)} onChange={(e) => setData({ ...data, is_active: e.target.checked })} />
                  Нода активна
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={verifyOnSave} onChange={(e) => setVerifyOnSave(e.target.checked)} />
                  Проверить перед сохранением
                </label>
              </div>
            </div>

            <div className="flex flex-wrap gap-2 pt-2">
              <button type="button" disabled={testing} onClick={runTest}
                className="px-3.5 py-2 rounded-xl border border-zinc-700 hover:bg-zinc-800 text-xs font-medium flex items-center gap-1.5 disabled:opacity-50">
                <RefreshCw size={14} className={testing ? 'animate-spin' : ''} /> Проверить сейчас
              </button>
              <button type="submit" disabled={saving}
                className="flex-1 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-xs font-medium flex items-center justify-center gap-1.5 disabled:opacity-50">
                <Save size={14} /> {saving ? 'Сохранение...' : 'Сохранить изменения'}
              </button>
            </div>
          </>
        )}
      </form>
    </div>
  );
}
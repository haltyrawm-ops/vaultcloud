import crypto from 'crypto';
import Redis from 'ioredis';
import { TelegramClient } from 'teleproto';
import { StringSession } from 'teleproto/sessions';
import { CustomFile } from 'teleproto/client/uploads';
import { LogFn, RuntimeConfig, withRetry } from './core';

export type TgNodeMode = 'bot_api' | 'mtproto_bot' | 'mtproto_user';

export interface TgNode {
  id: string;
  name: string;
  mode: TgNodeMode;
  chatId: string;
  token?: string;
  session?: string;
  apiIdOverride?: number;
  apiHashOverride?: string;
  isActive?: boolean;
  cooldownUntil?: number;
}

export interface TgUploadedMeta {
  tgNodeId: string;
  tgFileId: string;
  tgMessageId: number;
}

interface PendingAuth {
  client: TelegramClient;
  name: string;
  chatId: string;
  apiId: number;
  apiHash: string;
  stage: 'init' | 'need_code' | 'need_password' | 'done';
  resolveCode?: (code: string) => void;
  resolvePassword?: (pwd: string) => void;
  notify?: (res: { status: string; error?: string; session?: string }) => void;
}

export class TgClusterEngine {
  private nodes = new Map<string, TgNode>();
  private mtClients = new Map<string, TelegramClient>();
  private pendingAuths = new Map<string, PendingAuth>();
  private rrKeys: string[] = [];
  private rrIndex = 0;
  private lastCall = new Map<string, number>();
  // Защита от наложения фоновых reconcile-проходов (setInterval в вызывающем коде):
  // пока один reconcile не завершился, следующий тик интервала его пропускает.
  private reconcileRunning = false;

  constructor(
    private redis: Redis,
    private cryptoHelper: { decryptBuffer(encrypted: Buffer, dek: Buffer, ivHex: string, authTagHex: string): Buffer },
    private getConfig: () => RuntimeConfig,
    private log: LogFn
  ) {}

  private baseUrl() {
    return (this.getConfig().tg_api_url || 'https://api.telegram.org').replace(/\/+$/, '');
  }

  private timeoutSignal() {
    const sec = Math.max(15, this.getConfig().request_timeout_sec || 120);
    return AbortSignal.timeout(sec * 1000);
  }

  private resolveCreds(apiIdOverride?: number, apiHashOverride?: string) {
    const cfg = this.getConfig();
    const apiId = Number(apiIdOverride || cfg.tg_api_id);
    const apiHash = (apiHashOverride || cfg.tg_api_hash || '').trim();
    if (!apiId || !apiHash) {
      const err: any = new Error('Задайте API ID и API Hash в разделе «Настройки» (или укажите их прямо для аккаунта).');
      err.noRetry = true;
      throw err;
    }
    return { apiId, apiHash };
  }

  public async setNodes(list: TgNode[]) {
    const presentIds = new Set(list.map((n) => n.id));
    for (const [id, client] of this.mtClients.entries()) {
      if (!presentIds.has(id)) {
        await client.disconnect().catch(() => {});
        this.mtClients.delete(id);
      }
    }
    this.nodes.clear();
    for (const n of list) this.nodes.set(n.id, n);
    // В ротацию на загрузку идут только активные ноды
    this.rrKeys = list.filter((n) => n.isActive !== false).map((n) => n.id);
  }

  public hasNodes() {
    return this.rrKeys.length > 0;
  }

  /**
   * Запуск фоновой reconcile-операции под мьютексом isRunning:
   * если предыдущий проход ещё идёт — сразу возвращаем null, не накладываясь.
   */
  public async runReconcile<T>(fn: () => Promise<T>): Promise<T | null> {
    if (this.reconcileRunning) return null;
    this.reconcileRunning = true;
    try {
      return await fn();
    } finally {
      this.reconcileRunning = false;
    }
  }

  public isReconcileRunning() {
    return this.reconcileRunning;
  }

  public getNodesStatus() {
    const now = Date.now();
    return Array.from(this.nodes.values()).map((n) => ({
      id: n.id,
      name: n.name,
      mode: n.mode,
      chatId: n.chatId,
      isActive: n.isActive !== false,
      status: n.isActive === false ? 'disabled' : n.cooldownUntil && n.cooldownUntil > now ? 'cooldown' : 'online',
      cooldownSec: n.cooldownUntil && n.cooldownUntil > now ? Math.ceil((n.cooldownUntil - now) / 1000) : 0,
    }));
  }

  private async dropMtClient(nodeId: string) {
    const c = this.mtClients.get(nodeId);
    if (c) {
      await c.disconnect().catch(() => {});
      this.mtClients.delete(nodeId);
    }
  }

  private async getMtClient(node: TgNode): Promise<TelegramClient> {
    const existing = this.mtClients.get(node.id);
    if (existing && existing.connected) return existing;

    await this.dropMtClient(node.id);
    const { apiId, apiHash } = this.resolveCreds(node.apiIdOverride, node.apiHashOverride);
    const client = new TelegramClient(new StringSession(node.session || ''), apiId, apiHash, {
      connectionRetries: 5,
    });
    (client as any).setLogLevel?.('none');

    if (node.mode === 'mtproto_bot') {
      await client.start({ botAuthToken: node.token! });
    } else {
      await client.connect();
      if (!(await client.isUserAuthorized())) {
        const err: any = new Error(`Сессия аккаунта "${node.name}" отозвана — переподключите аккаунт.`);
        err.noRetry = true;
        throw err;
      }
      await client.getDialogs({ limit: 50 }).catch(() => {});
    }

    this.mtClients.set(node.id, client);
    return client;
  }

  private formatTarget(chatId: string): string | number {
    const s = chatId.trim();
    if (s === 'me' || s.startsWith('@')) return s;
    return Number(s);
  }

  public async testAndCreateBotSession(
    mode: 'bot_api' | 'mtproto_bot',
    token: string,
    chatId: string,
    apiIdOverride?: number,
    apiHashOverride?: string
  ): Promise<{ session?: string; label: string }> {
    if (mode === 'bot_api') {
      const api = this.baseUrl();
      const meRes = await fetch(`${api}/bot${token}/getMe`, { signal: this.timeoutSignal() });
      const me: any = await meRes.json();
      if (!me.ok) throw new Error(`Неверный токен бота: ${me.description}`);
      const chatRes = await fetch(`${api}/bot${token}/getChat?chat_id=${encodeURIComponent(chatId)}`, { signal: this.timeoutSignal() });
      const chat: any = await chatRes.json();
      if (!chat.ok) throw new Error(`Бот не видит канал ${chatId}. Добавьте бота в администраторы канала!`);
      return { label: `@${me.result.username} -> ${chat.result.title}` };
    }

    const { apiId, apiHash } = this.resolveCreds(apiIdOverride, apiHashOverride);
    const client = new TelegramClient(new StringSession(''), apiId, apiHash, { connectionRetries: 3 });
    (client as any).setLogLevel?.('none');
    await client.start({ botAuthToken: token });
    const me: any = await client.getMe();
    await client.getEntity(this.formatTarget(chatId));
    const session = String(client.session.save() || '');
    await client.disconnect().catch(() => {});
    return { session, label: `@${me.username || 'bot'} (MTProto)` };
  }

  public async startUserAuth(
    name: string,
    phone: string,
    chatId: string,
    apiIdOverride?: number,
    apiHashOverride?: string
  ): Promise<{ authId: string; status: string }> {
    const { apiId, apiHash } = this.resolveCreds(apiIdOverride, apiHashOverride);
    const client = new TelegramClient(new StringSession(''), apiId, apiHash, { connectionRetries: 3 });
    (client as any).setLogLevel?.('none');

    const authId = crypto.randomUUID();
    const entry: PendingAuth = { client, name, chatId: chatId || 'me', apiId, apiHash, stage: 'init' };
    this.pendingAuths.set(authId, entry);

    const firstPrompt = new Promise<{ status: string; error?: string }>((resolve) => {
      entry.notify = (res) => {
        entry.notify = undefined;
        resolve(res);
      };
    });

    client
      .start({
        phoneNumber: async () => phone.trim(),
        phoneCode: async () => {
          entry.stage = 'need_code';
          entry.notify?.({ status: 'need_code' });
          return new Promise<string>((res) => {
            entry.resolveCode = res;
          });
        },
        password: async () => {
          entry.stage = 'need_password';
          entry.notify?.({ status: 'need_password' });
          return new Promise<string>((res) => {
            entry.resolvePassword = res;
          });
        },
        onError: async (err: Error) => {
          const msg = err?.message || String(err);
          const fatal = entry.stage === 'init' || msg.includes('API_ID') || msg.includes('PHONE_NUMBER');
          entry.notify?.({ status: 'error', error: msg });
          return fatal;
        },
      })
      .then(async () => {
        entry.stage = 'done';
        await client.getDialogs({ limit: 50 }).catch(() => {});
        if (entry.chatId !== 'me') {
          await client.getEntity(this.formatTarget(entry.chatId)).catch(() => {});
        }
        const session = String(client.session.save() || '');
        await client.disconnect().catch(() => {});
        entry.notify?.({ status: 'done', session });
      })
      .catch((err) => {
        entry.notify?.({ status: 'error', error: err?.message || String(err) });
        this.pendingAuths.delete(authId);
      });

    const result = await firstPrompt;
    if (result.status === 'error') {
      this.pendingAuths.delete(authId);
      throw new Error(result.error || 'Ошибка подключения к Telegram');
    }
    return { authId, status: result.status };
  }

  public async verifyUserAuth(
    authId: string,
    code?: string,
    password?: string
  ): Promise<{
    status: string;
    session?: string;
    name: string;
    chatId: string;
    apiId: number;
    apiHash: string;
  }> {
    const entry = this.pendingAuths.get(authId);
    if (!entry) throw new Error('Сессия входа истекла, начните заново');

    const nextWaiter = new Promise<{ status: string; error?: string; session?: string }>((resolve) => {
      entry.notify = (res) => {
        entry.notify = undefined;
        resolve(res);
      };
    });

    if (entry.stage === 'need_code' && code) entry.resolveCode?.(code.trim());
    else if (entry.stage === 'need_password' && password) entry.resolvePassword?.(password);
    else throw new Error('Ожидается другой шаг авторизации');

    const res = await nextWaiter;
    if (res.status === 'error') throw new Error(res.error || 'Неверный код или пароль');
    if (res.status === 'done') {
      this.pendingAuths.delete(authId);
      return {
        status: 'done',
        session: res.session,
        name: entry.name,
        chatId: entry.chatId,
        apiId: entry.apiId,
        apiHash: entry.apiHash,
      };
    }
    return {
      status: res.status,
      name: entry.name,
      chatId: entry.chatId,
      apiId: entry.apiId,
      apiHash: entry.apiHash,
    };
  }

  private async acquireNode(specificId?: string): Promise<TgNode> {
    if (specificId) {
      // Для скачивания и удаления разрешаем обращаться даже к ноде на паузе
      const n = this.nodes.get(specificId);
      if (!n) {
        const err: any = new Error(`TG нода ${specificId} удалена из системы`);
        err.noRetry = true;
        throw err;
      }
      await this.throttle(n.id);
      return n;
    }
    if (!this.rrKeys.length) {
      const err: any = new Error('Нет активных Telegram-нод');
      err.noRetry = true;
      throw err;
    }

    const now = Date.now();
    for (let i = 0; i < this.rrKeys.length; i++) {
      const key = this.rrKeys[this.rrIndex % this.rrKeys.length];
      this.rrIndex++;
      const node = this.nodes.get(key)!;
      if (node.cooldownUntil && node.cooldownUntil > now) continue;
      await this.throttle(node.id);
      return node;
    }
    const fallback = this.nodes.get(this.rrKeys[0])!;
    this.log('WARN', 'TG', `Все TG-ноды в cooldown, ожидание 2с на ${fallback.name}`);
    await new Promise((r) => setTimeout(r, 2000));
    return fallback;
  }

  private async throttle(nodeId: string) {
    const cfg = this.getConfig();
    const now = Date.now();
    const last = this.lastCall.get(nodeId) || 0;
    const wait = cfg.tg_throttle_ms - (now - last);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.lastCall.set(nodeId, Date.now());
  }

  public async uploadEncryptedChunk(encryptedBuf: Buffer, chunkIndex = 0): Promise<TgUploadedMeta> {
    const cfg = this.getConfig();
    return withRetry(
      async () => {
        const t0 = Date.now();
        const node = await this.acquireNode();
        const fakeName = `${crypto.randomUUID()}.dat`;

        try {
          if (node.mode === 'mtproto_bot' || node.mode === 'mtproto_user') {
            const client = await this.getMtClient(node);
            const sent = await client.sendFile(this.formatTarget(node.chatId), {
              file: new CustomFile(fakeName, encryptedBuf.length, '', encryptedBuf),
              forceDocument: true,
              silent: true,
              workers: Math.max(1, Math.min(8, cfg.tg_mtproto_workers || 4)),
            });
            const ms = Date.now() - t0;
            if (cfg.log_chunk_details) {
              const mbps = ((encryptedBuf.length / 1024 / 1024) / Math.max(0.001, ms / 1000)).toFixed(1);
              this.log('INFO', 'TG', `[MTProto] Чанк #${chunkIndex} -> ${node.name} за ${ms} мс (${mbps} МБ/с)`);
            }
            return { tgNodeId: node.id, tgFileId: `mtproto:${sent.id}`, tgMessageId: sent.id };
          }

          const api = this.baseUrl();
          const form = new FormData();
          form.append('chat_id', node.chatId);
          form.append('disable_notification', 'true');
          form.append('document', new Blob([new Uint8Array(encryptedBuf)], { type: 'application/octet-stream' }), fakeName);

          const res = await fetch(`${api}/bot${node.token}/sendDocument`, {
            method: 'POST',
            body: form,
            signal: this.timeoutSignal(),
          });
          const data: any = await res.json();

          if (!data.ok) {
            if (data.error_code === 429) {
              const retrySec = data.parameters?.retry_after || cfg.tg_cooldown_sec;
              node.cooldownUntil = Date.now() + retrySec * 1000;
              throw new Error(`429 Too Many Requests (пауза ${retrySec}с)`);
            }
            throw new Error(`Telegram API [${data.error_code}]: ${data.description}`);
          }

          const ms = Date.now() - t0;
          if (cfg.log_chunk_details) {
            const mbps = ((encryptedBuf.length / 1024 / 1024) / Math.max(0.001, ms / 1000)).toFixed(1);
            this.log('INFO', 'TG', `[BotAPI] Чанк #${chunkIndex} -> ${node.name} за ${ms} мс (${mbps} МБ/с)`);
          }
          return { tgNodeId: node.id, tgFileId: data.result.document.file_id, tgMessageId: data.result.message_id };
        } catch (err: any) {
          if (err?.seconds) node.cooldownUntil = Date.now() + err.seconds * 1000;
          else if (!node.cooldownUntil || node.cooldownUntil < Date.now()) node.cooldownUntil = Date.now() + 3000;
          if (node.mode !== 'bot_api') await this.dropMtClient(node.id);
          throw err;
        }
      },
      cfg.max_retries,
      (attempt, err, delayMs) => {
        this.log('WARN', 'TG', `Сбой чанка #${chunkIndex} (${err.message}). Повтор ${attempt}/${cfg.max_retries} через ${delayMs} мс`);
      }
    );
  }

  public async downloadAndDecryptChunk(
    tgNodeId: string,
    tgFileId: string,
    tgMessageId: number,
    dek: Buffer,
    ivHex: string,
    authTagHex: string,
    chunkIndex = 0
  ): Promise<Buffer> {
    const cfg = this.getConfig();
    return withRetry(
      async () => {
        const t0 = Date.now();
        const cacheKey = `chunk:tg:${tgNodeId}:${tgMessageId}:${tgFileId}`;

        if (cfg.cache_chunk_ttl_sec > 0) {
          const cachedEnc = await this.redis.getBuffer(cacheKey);
          if (cachedEnc) {
            if (cfg.log_chunk_details) {
              this.log('INFO', 'STREAM', `Чанк #${chunkIndex} отдан из Redis Cache за ${Date.now() - t0} мс (TG)`);
            }
            return this.cryptoHelper.decryptBuffer(cachedEnc, dek, ivHex, authTagHex);
          }
        }

        const node = await this.acquireNode(tgNodeId);
        let encBuf: Buffer;

        try {
          if (tgFileId.startsWith('mtproto:') || node.mode === 'mtproto_bot' || node.mode === 'mtproto_user') {
            const client = await this.getMtClient(node);
            const msgs = await client.getMessages(this.formatTarget(node.chatId), { ids: [tgMessageId] });
            if (!msgs?.[0]) throw new Error(`Сообщение #${tgMessageId} не найдено в ${node.name}`);
            encBuf = (await client.downloadMedia(msgs[0])) as Buffer;
            if (!Buffer.isBuffer(encBuf) || encBuf.length === 0) {
              throw new Error(`Telegram вернул пустой буфер для сообщения #${tgMessageId}`);
            }
          } else {
            const api = this.baseUrl();
            const urlKey = `tgurl:${tgFileId}`;
            let filePath = cfg.cache_url_ttl_sec > 0 ? await this.redis.get(urlKey) : null;

            if (!filePath) {
              const res = await fetch(`${api}/bot${node.token}/getFile?file_id=${encodeURIComponent(tgFileId)}`, {
                signal: this.timeoutSignal(),
              });
              const data: any = await res.json();
              if (!data.ok) throw new Error(`TG getFile error: ${data.description}`);
              filePath = data.result.file_path;
              if (cfg.cache_url_ttl_sec > 0) await this.redis.set(urlKey, filePath!, 'EX', cfg.cache_url_ttl_sec);
            }

            const fileRes = await fetch(`${api}/file/bot${node.token}/${filePath}`, { signal: this.timeoutSignal() });
            if (!fileRes.ok) throw new Error(`TG download failed: ${fileRes.status}`);
            encBuf = Buffer.from(await fileRes.arrayBuffer());
          }
        } catch (err) {
          if (node.mode !== 'bot_api') await this.dropMtClient(node.id);
          throw err;
        }

        // Sanity-проверка длины ДО дешифровки: если облако вернуло обрезанный/частичный
        // документ, AES-GCM упал бы с невнятной ошибкой auth tag. Последний чанк файла
        // может быть короче chunk_size, поэтому проверяем только "не пустой и не
        // явно огромный" буфер; точная сверка size_bytes остаётся у вызывающего кода.
        if (encBuf.length === 0 || encBuf.length > 2 * 1024 * 1024 * 1024) {
          throw new Error(`TG вернул некорректную длину чанка #${chunkIndex}: ${encBuf.length} Б`);
        }
        if (cfg.cache_chunk_ttl_sec > 0) {
          await this.redis.set(cacheKey, encBuf, 'EX', cfg.cache_chunk_ttl_sec).catch(() => {});
        }
        if (cfg.log_chunk_details) {
          this.log('INFO', 'STREAM', `Чанк #${chunkIndex} скачан из TG (${node.mode}) за ${Date.now() - t0} мс`);
        }
        return this.cryptoHelper.decryptBuffer(encBuf, dek, ivHex, authTagHex);
      },
      cfg.max_retries,
      (attempt, err, delayMs) => {
        this.log('WARN', 'STREAM', `Повтор скачивания TG чанка #${chunkIndex} (${attempt}): ${err.message} (через ${delayMs} мс)`);
      }
    );
  }

  /**
   * Физическое удаление сообщений с чанками из Telegram-каналов / Избранного
   */
  public async deleteChunks(
    chunks: Array<{ tgNodeId: string; tgFileId?: string | null; tgMessageId?: number | null }>
  ): Promise<void> {
    const byNode = new Map<string, typeof chunks>();
    for (const c of chunks) {
      if (!c.tgNodeId || !c.tgMessageId) continue;
      const arr = byNode.get(c.tgNodeId) || [];
      arr.push(c);
      byNode.set(c.tgNodeId, arr);
    }

    for (const [nodeId, list] of byNode.entries()) {
      let node: TgNode;
      try {
        node = await this.acquireNode(nodeId);
      } catch {
        continue;
      }

      // Чистим кэш Redis
      for (const c of list) {
        if (c.tgFileId) {
          await this.redis.del(`chunk:tg:${nodeId}:${c.tgMessageId}:${c.tgFileId}`).catch(() => {});
          await this.redis.del(`tgurl:${c.tgFileId}`).catch(() => {});
        }
      }

      const msgIds = Array.from(new Set(list.map((c) => c.tgMessageId!).filter(Boolean)));

      if (node.mode === 'mtproto_bot' || node.mode === 'mtproto_user') {
        try {
          const client = await this.getMtClient(node);
          for (let i = 0; i < msgIds.length; i += 100) {
            const batch = msgIds.slice(i, i + 100);
            await client.deleteMessages(this.formatTarget(node.chatId), batch, { revoke: true });
          }
          this.log('INFO', 'TG', `[MTProto] Удалено ${msgIds.length} сообщений с чанками из ${node.name}`);
        } catch (err: any) {
          this.log('WARN', 'TG', `Не удалось удалить сообщения в ${node.name}: ${err.message}`);
        }
      } else {
        const api = this.baseUrl();
        let deleted = 0;
        for (const msgId of msgIds) {
          try {
            await this.throttle(node.id);
            const res = await fetch(`${api}/bot${node.token}/deleteMessage`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ chat_id: node.chatId, message_id: msgId }),
              signal: this.timeoutSignal(),
            });
            const data: any = await res.json();
            if (data.ok) deleted++;
          } catch {
            // Игнорируем единичные ошибки (напр. сообщение старше 48 часов для Bot API)
          }
        }
        this.log('INFO', 'TG', `[BotAPI] Удалено ${deleted}/${msgIds.length} сообщений из ${node.name}`);
      }
    }
  }
}
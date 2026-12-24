import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, unlink, type FileHandle } from 'node:fs/promises';
import { descriptorPath, DESCRIPTOR_PATHS } from './descriptor-path.js';
import { MANAGED_USERNAME, MAX_MANAGED_BOTS, type ManagedBotRecord, type ManagedBotsState, type Store } from './state.js';

const NOFOLLOW = constants.O_NOFOLLOW;
const TOKEN = /^(\d{1,15}):[A-Za-z0-9_-]{20,}$/;
const USAGE = 'Usage: /managedbot new <username ending in bot> [display name] | status | cancel | adopt <botId>';

/** Fixed, value-free failure code. The message is the code: no path, errno text or token can ride along. */
export class ManagedBotError extends Error {
  constructor(readonly code: string, readonly uncertain = false) { super(code); }
}

export const MANAGED_STATUS_TOOL = {
  name: 'managed_bot_status',
  description: 'Read-only: managed-bot onboarding status (live request, observed bots, credential references). Never returns tokens, hashes, lengths or filesystem paths. Creation and adoption are owner-private Telegram commands, not tools.',
  inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
};

/**
 * Private credential directory. The connector never creates it. A token is published with link(2) from a
 * 0600 temporary file, so an existing name is never replaced. Linux and macOS: the verified directory descriptor
 * names the directory (descriptor-path.ts), so a swapped path cannot redirect later operations.
 */
export class CredentialDirectory {
  constructor(readonly directory: string, private readonly uid: number | undefined = process.getuid?.()) {
    if (!directory.startsWith('/') || directory.includes('\0') || directory === '/' || directory.split('/').slice(1).some((part) => part === '' || part === '.' || part === '..')) throw new ManagedBotError('credential-dir-invalid');
  }

  /** An ancestor must be a real directory that only root or the connector user controls. Root-owned sticky directories (such as /tmp) may be world-writable. */
  private ancestorTrusted(info: Awaited<ReturnType<FileHandle['stat']>>): boolean {
    if (!info.isDirectory()) return false;
    if (Number(info.uid) !== 0 && this.uid !== undefined && Number(info.uid) !== this.uid) return false;
    const mode = Number(info.mode);
    if ((mode & 0o022) !== 0 && !((mode & 0o1000) !== 0 && Number(info.uid) === 0)) return false;
    return true;
  }

  /**
   * Walks the configured path from "/" one component at a time. Every step is opened relative to the previous
   * verified descriptor (descriptor-path.ts) with O_NOFOLLOW|O_DIRECTORY, so a link anywhere in the path,
   * not just in the last component, is refused, and a swapped path cannot redirect later operations.
   */
  private async openDirectory(): Promise<FileHandle> {
    if (!DESCRIPTOR_PATHS) throw new ManagedBotError('credential-dir-unsafe');
    const unsafe = (): ManagedBotError => new ManagedBotError('credential-dir-unsafe');
    let current: FileHandle;
    try { current = await open('/', constants.O_RDONLY | constants.O_DIRECTORY); } catch { throw unsafe(); }
    try {
      if (!this.ancestorTrusted(await current.stat())) throw unsafe();
      const parts = this.directory.split('/').slice(1);
      for (let i = 0; i < parts.length; i++) {
        let next: FileHandle;
        try { next = await open(`${await descriptorPath(current)}/${parts[i]}`, constants.O_RDONLY | constants.O_DIRECTORY | NOFOLLOW); } catch { throw unsafe(); }
        await current.close().catch(() => {});
        current = next;
        const info = await current.stat();
        if (i < parts.length - 1) { if (!this.ancestorTrusted(info)) throw unsafe(); continue; }
        if (!info.isDirectory() || (this.uid !== undefined && info.uid !== this.uid) || (info.mode & 0o077) !== 0) throw unsafe();
      }
      return current;
    } catch (e) { await current.close().catch(() => {}); throw e instanceof ManagedBotError ? e : unsafe(); }
  }

  async check(): Promise<void> { await (await this.openDirectory()).close(); }

  /** Publishes `<botId>.token`. Refuses an existing name. Returns the relative reference only. */
  async publish(botId: number, token: string): Promise<string> {
    const name = `${botId}.token`;
    const dir = await this.openDirectory();
    const base = await descriptorPath(dir);
    const temporary = `${base}/.incoming-${randomBytes(12).toString('hex')}`;
    let linked = false;
    try {
      let file: FileHandle;
      try { file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600); }
      catch { throw new ManagedBotError('credential-write-failed'); }
      try { await file.writeFile(token, 'utf8'); await file.sync(); }
      catch { throw new ManagedBotError('credential-write-failed'); }
      finally { await file.close().catch(() => {}); }
      try { await link(temporary, `${base}/${name}`); }
      catch (e) { throw new ManagedBotError((e as NodeJS.ErrnoException).code === 'EEXIST' ? 'credential-exists' : 'credential-write-failed'); }
      linked = true;
      await unlink(temporary).catch(() => {});
      try { await dir.sync(); }
      catch { throw new ManagedBotError('credential-sync-failed', true); }
      let final: Awaited<ReturnType<typeof lstat>>;
      try { final = await lstat(`${base}/${name}`); } catch { throw new ManagedBotError('credential-verify-failed', true); }
      if (!final.isFile() || final.nlink !== 1 || (final.mode & 0o777) !== 0o600 || (this.uid !== undefined && final.uid !== this.uid)) throw new ManagedBotError('credential-verify-failed', true);
      return name;
    } catch (e) {
      if (!linked) await unlink(temporary).catch(() => {});
      throw e;
    } finally { await dir.close().catch(() => {}); }
  }
}

export interface ManagedDeps {
  fetchToken(botId: number): Promise<unknown>;
  now(): number;
  log(code: string): void;
}

/**
 * Owner-only managed-bot onboarding. Intent comes only from owner-private commands; token retrieval is bound to
 * an observed ManagedBotUpdated whose creator is the configured owner. Nothing here rotates, revokes, retries
 * or overwrites, and nothing but fixed codes reaches logs, state or replies.
 */
export class ManagedBots {
  available = false;
  unavailableReason = 'not-initialized';
  private managerUsername?: string;
  constructor(private readonly store: Store, private readonly credentials: CredentialDirectory, private readonly deps: ManagedDeps, private readonly owner: number, private readonly ttlMs: number) {}

  private data(): ManagedBotsState { return this.store.data.managedBots ??= { bots: [], denied: 0 }; }
  private receipt(what: string, outcome: string): void { this.store.receipt(`managed:${what}`, outcome); }

  /** Runs after getMe at every start. A fetch that was in flight at a restart is never resumed or retried. */
  async init(me: { username?: string; can_manage_bots?: boolean }): Promise<void> {
    this.managerUsername = me.username;
    this.available = false;
    if (me.can_manage_bots !== true) this.unavailableReason = 'bot-management-disabled';
    else if (!me.username || !/^[A-Za-z0-9_]{3,32}$/.test(me.username)) this.unavailableReason = 'manager-username-missing';
    else {
      try { await this.credentials.check(); this.available = true; this.unavailableReason = ''; }
      catch (e) { this.unavailableReason = e instanceof ManagedBotError ? e.code : 'credential-dir-unsafe'; }
    }
    for (const bot of this.store.data.managedBots?.bots ?? []) if (bot.status === 'fetching') { bot.status = 'uncertain'; bot.reason = 'restart-during-fetch'; }
    if (!this.available) this.deps.log(`managed bots unavailable: ${this.unavailableReason}`);
  }

  private live(): NonNullable<ManagedBotsState['intent']> | undefined {
    const data = this.data();
    const intent = data.intent;
    if (!intent) return undefined;
    if (this.deps.now() >= intent.expiresAt) { delete data.intent; this.receipt(intent.id, 'intent-expired'); this.store.save(); return undefined; }
    return intent;
  }

  status(): Record<string, unknown> {
    const intent = this.live();
    return {
      enabled: true, available: this.available, ...(this.available ? {} : { unavailableReason: this.unavailableReason }),
      intent: intent ? { username: intent.username, expiresAt: new Date(intent.expiresAt).toISOString() } : null,
      bots: this.data().bots.map((b) => ({ botId: b.botId, username: b.username, status: b.status, repeatCount: b.repeatCount, ...(b.credential ? { credentialRef: b.credential } : {}), ...(b.reason ? { reason: b.reason } : {}) })),
      deniedCreatorEvents: this.data().denied,
    };
  }

  /** Owner-private command text, already envelope-checked by the server. Returns the reply text. */
  async command(text: string): Promise<string> {
    const args = text.trim().split(/\s+/);
    const sub = (args[1] ?? '').toLowerCase();
    if (args[0] !== '/managedbot') return USAGE;
    if (sub === 'status') return this.statusText();
    if (sub === 'cancel') {
      const intent = this.live();
      if (!intent) return 'No live managed-bot request.';
      delete this.data().intent; this.receipt(intent.id, 'intent-cancelled'); this.store.save();
      return `Cancelled the request for @${intent.username}. An already-created bot is unaffected.`;
    }
    if (!this.available) return `Managed bot creation is unavailable (${this.unavailableReason}). Nothing was created or fetched.`;
    if (sub === 'new') return this.newRequest(args);
    if (sub === 'adopt' && args.length === 3) return this.adopt(args[2]);
    return USAGE;
  }

  private statusText(): string {
    const s = this.status();
    const lines = [`Managed bots: ${this.available ? 'available' : `unavailable (${this.unavailableReason})`}`];
    const intent = s.intent as { username: string; expiresAt: string } | null;
    lines.push(intent ? `Live request: @${intent.username} until ${intent.expiresAt}` : 'No live request.');
    for (const b of this.data().bots) lines.push(`${b.botId} @${b.username || '?'} ${b.status}${b.credential ? ` ref=${b.credential}` : ''}${b.reason ? ` (${b.reason})` : ''}`);
    return lines.join('\n');
  }

  private newRequest(args: string[]): string {
    const username = args[2];
    const name = args.slice(3).join(' ');
    if (!username || !MANAGED_USERNAME.test(username) || [...name].length > 64 || /[\x00-\x1f\x7f]/.test(name)) return USAGE;
    const data = this.data();
    const live = this.live();
    if (live) return `A request for @${live.username} is already live until ${new Date(live.expiresAt).toISOString()}. Cancel it first.`;
    if (data.bots.length >= MAX_MANAGED_BOTS) return 'The managed-bot record ceiling is reached; nothing was requested.';
    if (data.bots.some((b) => b.username.toLowerCase() === username.toLowerCase())) return 'That username is already recorded; nothing was requested.';
    const now = this.deps.now();
    const intent = { id: randomBytes(6).toString('hex'), username, ...(name ? { name } : {}), createdAt: now, expiresAt: now + this.ttlMs };
    data.intent = intent; this.receipt(intent.id, 'intent-created'); this.store.save();
    const link = `https://t.me/newbot/${this.managerUsername}/${username}${name ? `?name=${encodeURIComponent(name)}` : ''}`;
    return `Open this link in Telegram and confirm creation:\n${link}\nValid until ${new Date(intent.expiresAt).toISOString()}. Only a bot created by you with exactly this username is accepted automatically.`;
  }

  private async adopt(raw: string): Promise<string> {
    const refuse = 'Only a quarantined bot that you created and that was already observed can be adopted. Nothing was fetched.';
    if (!/^[1-9]\d{0,14}$/.test(raw)) return USAGE;
    const record = this.data().bots.find((b) => b.botId === Number(raw));
    if (!record || record.creatorId !== this.owner || (record.status !== 'quarantined-unsolicited' && record.status !== 'quarantined-unmatched')) return refuse;
    this.receipt(`adopt-${record.botId}`, 'adopt-approved');
    const status = await this.fetchAndStore(record);
    return status === 'stored'
      ? `Stored the credential for @${record.username}; reference ${record.credential}.`
      : `Token retrieval did not complete (${record.reason}). It will not be retried automatically; reconcile manually.`;
  }

  /** One ManagedBotUpdated, already known to come from Telegram. Returns a fixed outcome code. */
  async event(raw: unknown): Promise<string> {
    const e = raw as { user?: { id?: unknown; is_bot?: unknown }; bot?: { id?: unknown; is_bot?: unknown; username?: unknown } } | null;
    const creatorId = e?.user?.id; const botId = e?.bot?.id;
    if (!Number.isSafeInteger(creatorId) || Number(creatorId) < 1 || !Number.isSafeInteger(botId) || Number(botId) < 1 || e?.bot?.is_bot !== true || typeof e?.user?.is_bot !== 'boolean') return 'managed-event-malformed';
    if (!this.available) return 'managed-event-unavailable';
    const data = this.data();
    const known = data.bots.find((b) => b.botId === botId);
    if (known) { known.repeatCount = Math.min(known.repeatCount + 1, 1_000_000); this.store.save(); return 'managed-event-known-bot'; }
    if (creatorId !== this.owner || e.user!.is_bot === true) { data.denied = Math.min(data.denied + 1, 1_000_000_000); this.store.save(); return 'managed-event-creator-denied'; }
    if (data.bots.length >= MAX_MANAGED_BOTS) return 'managed-event-ceiling';
    const username = typeof e.bot!.username === 'string' && MANAGED_USERNAME.test(e.bot!.username) ? e.bot!.username : '';
    const record: ManagedBotRecord = { botId: Number(botId), username, creatorId: Number(creatorId), status: 'quarantined-unsolicited', firstSeenAt: this.deps.now(), repeatCount: 0 };
    const intent = this.live();
    if (intent && username && intent.username.toLowerCase() === username.toLowerCase()) {
      record.status = 'fetching';
      data.bots.push(record); delete data.intent; this.receipt(intent.id, 'intent-consumed');
      try { this.store.save(); }
      catch { data.bots.pop(); data.intent = intent; throw new ManagedBotError('state-save-failed'); }
      await this.fetchAndStore(record, true);
      return `managed-event-bound-${record.status}`;
    }
    if (intent) record.status = 'quarantined-unmatched';
    data.bots.push(record); this.store.save();
    return `managed-event-${record.status}`;
  }

  /** Durably records the intent to fetch BEFORE the API call; never refetches, rotates or overwrites. */
  private async fetchAndStore(record: ManagedBotRecord, alreadySaved = false): Promise<ManagedBotRecord['status']> {
    if (!alreadySaved) { record.status = 'fetching'; delete record.reason; this.store.save(); }
    const settle = (status: ManagedBotRecord['status'], reason?: string, credential?: string): void => {
      record.status = status;
      if (reason) record.reason = reason; else delete record.reason;
      if (credential) record.credential = credential;
      try { this.store.save(); } catch { this.deps.log('managed-bot state save failed'); }
    };
    let token: unknown;
    try { token = await this.deps.fetchToken(record.botId); }
    catch { settle('failed', 'token-fetch-failed'); return record.status; }
    const match = typeof token === 'string' ? TOKEN.exec(token) : null;
    if (!match || Number(match[1]) !== record.botId) { token = undefined; settle('failed', 'token-invalid'); return record.status; }
    try { settle('stored', undefined, await this.credentials.publish(record.botId, token as string)); }
    catch (e) {
      const err = e instanceof ManagedBotError ? e : new ManagedBotError('credential-write-failed', true);
      settle(err.uncertain ? 'uncertain' : 'failed', err.code);
    } finally { token = undefined; }
    return record.status;
  }
}

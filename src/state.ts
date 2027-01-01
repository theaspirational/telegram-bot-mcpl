import type { ForwardAdmission } from './forwarding.js';
import type { DecisionState, DecisionAdmission } from './decisions.js';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { MAX_ALLOWED_BOTS } from './config.js';
import { WINDOWS } from './descriptor-path.js';
import type { ChannelDescriptor } from '@animalabs/mcpl-core';
import type { ForumTopic, Update } from 'grammy/types';

export interface Channel {
  descriptor: ChannelDescriptor;
  chatId: number;
  threadId: number;
  kind: string;
  subscribed: boolean;
  topicApproved?: boolean;
  hostSubscription?: 'open' | 'closed';
  unavailable?: boolean;
  topicName?: string;
  topicClosed?: boolean;
  membershipUnavailable?: boolean;
  topicDeleted?: boolean;
  createdByBot?: boolean;
  forumKnown?: boolean;
  topicHidden?: boolean;
  topicInfo?: ForumTopic;
  channelSendUncertain?: boolean;
}
export interface TopicCreateRequest { requestId: string; anchorId: string; chatId: number; name: string; icon_color?: number; icon_custom_emoji_id?: string; status: 'pending' | 'succeeded' | 'uncertain' | 'failed'; channelId?: string; }
export interface Pending { forwardAdmission?: ForwardAdmission; update: Update; receivedAt: number; attempts: number; nextAttempt: number; lastError?: string; callbackAck?: 'acknowledged' | 'failed'; decisionAdmission?: DecisionAdmission; }
export interface Media { uri: string; fileId: string; channelId: string; userId?: number; mimeType: string; name: string; size?: number; }
export interface Sent { reactionExcerpt?: string; forwardGeneration?: string; channelId: string; messageId: number; callbacks: string[]; }
export interface Receipt { id: string; status: string; at: number; }
export interface MessageBinding { channelId: string; messageId: number; }
export const MANAGED_USERNAME = /^[A-Za-z][A-Za-z0-9_]{1,28}[Bb][Oo][Tt]$/;
export const MAX_MANAGED_BOTS = 50;
export const MANAGED_STATUSES = ['quarantined-unsolicited', 'quarantined-unmatched', 'fetching', 'stored', 'uncertain', 'failed'] as const;
export interface ManagedBotIntent { id: string; username: string; name?: string; createdAt: number; expiresAt: number; }
export interface ManagedBotRecord { botId: number; username: string; creatorId: number; status: (typeof MANAGED_STATUSES)[number]; firstSeenAt: number; repeatCount: number; credential?: string; reason?: string; }
export interface ManagedBotsState { intent?: ManagedBotIntent; bots: ManagedBotRecord[]; denied: number; }
export interface Data {
  decisions?: DecisionState;
  version: 1;
  botId: number | null;
  offset: number;
  channels: Record<string, Channel>;
  pending: Pending[];
  media: Record<string, Media>;
  sent: Sent[];
  receipts: Receipt[];
  botAdmission?: { ownerUserId: number; mode: 'any' | 'listed' };
  botWake?: { ownerUserId: number; mode: 'any' | 'listed' };
  allowedBots?: { ownerUserId: number; ids: number[] };
  groups?: { ownerUserId: number; chats: number[] };
  groupCandidates?: Array<{ chatId: number; type: 'group' | 'supergroup'; title: string; membershipStatus: string }>;
  knownMessages?: MessageBinding[];
  topicRequests?: TopicCreateRequest[];
  managedBots?: ManagedBotsState;
}
export const MAX_GROUPS = 100;
export const MAX_GROUP_CANDIDATES = 32;
export const MAX_KNOWN_MESSAGES = 2000;
export const MAX_TOPIC_REQUESTS = 200;
export const MAX_PENDING = 1000;
export const MAX_STATE_BYTES = 32 * 1024 * 1024;

/** Windows refuses a rename while another program, such as its virus scanner, has the file open. That passes. */
function replace(from: string, to: string): void {
  for (let left = WINDOWS ? 60 : 0; ; left--) {
    try { return renameSync(from, to); }
    catch (e) { if (!left || !['EPERM', 'EACCES', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e; }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
}

/** ponytail: bounded atomic JSON snapshots; use SQLite if >1000 pending updates or snapshot cost matters. */
export class Store {
  data: Data;
  private lock: string;
  constructor(readonly file: string) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.lock = `${file}.lock`;
    // Windows has no signal to end a program by, so an owner that was ended could not take its lock away.
    if (WINDOWS && this.ownerEnded()) rmSync(this.lock, { recursive: true, force: true });
    try { mkdirSync(this.lock, { mode: 0o700 }); }
    catch { throw new Error('state ownership lock exists; stop the owner, or inspect and remove the stale lock before recovery'); }
    writeFileSync(`${this.lock}/pid`, String(process.pid), { mode: 0o600 });
    try {
      this.data = existsSync(file) ? this.load(file) : { version: 1, botId: null, offset: 0, channels: {}, pending: [], media: {}, sent: [], receipts: [] };
    } catch { this.close(); throw new Error('state is corrupt or unsupported; refusing to start'); }
  }
  private ownerEnded(): boolean {
    let pid: number;
    try { pid = Number(readFileSync(`${this.lock}/pid`, 'utf8')); } catch { return false; }
    if (!Number.isSafeInteger(pid) || pid < 1) return false;
    try { process.kill(pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === 'ESRCH'; }
  }
  private load(file: string): Data {
    if (statSync(file).size > MAX_STATE_BYTES) throw new Error('state too large');
    const d = JSON.parse(readFileSync(file, 'utf8')) as Data;
    if (d.version !== 1 || !Number.isSafeInteger(d.offset) || d.offset < 0 || !(d.botId === null || Number.isSafeInteger(d.botId)) || !Array.isArray(d.pending) || d.pending.length > MAX_PENDING || !Array.isArray(d.sent) || !Array.isArray(d.receipts) || !d.channels || !d.media) throw new Error('invalid state');
    for (const p of d.pending) if (!Number.isSafeInteger(p.update?.update_id) || !Number.isFinite(p.receivedAt) || !Number.isSafeInteger(p.attempts) || p.attempts < 0 || !Number.isFinite(p.nextAttempt) || p.nextAttempt < 0) throw new Error('invalid pending update');
    for (const [id, c] of Object.entries(d.channels)) if (c.descriptor?.id !== id || !Number.isSafeInteger(c.chatId) || !Number.isSafeInteger(c.threadId) || typeof c.subscribed !== 'boolean') throw new Error('invalid channel');
    for (const c of Object.values(d.channels)) for (const field of ['topicDeleted', 'createdByBot', 'forumKnown', 'topicHidden', 'topicApproved'] as const) if (c[field] !== undefined && typeof c[field] !== 'boolean') throw new Error('invalid topic catalog');
    for (const c of Object.values(d.channels)) if (c.hostSubscription !== undefined && c.hostSubscription !== 'open' && c.hostSubscription !== 'closed') throw new Error('invalid host subscription');
    for (const c of Object.values(d.channels)) if (c.topicInfo !== undefined && (c.topicInfo.message_thread_id !== c.threadId || c.threadId < 1 || typeof c.topicInfo.name !== 'string' || !c.topicInfo.name.length || [...c.topicInfo.name].length > 128 || !Number.isSafeInteger(c.topicInfo.icon_color) || c.topicInfo.icon_color < 0 || c.topicInfo.icon_color > 0xffffff || c.topicInfo.icon_custom_emoji_id !== undefined && typeof c.topicInfo.icon_custom_emoji_id !== 'string')) throw new Error('invalid topic information');
    for (const [uri, m] of Object.entries(d.media)) if (m.uri !== uri || typeof m.fileId !== 'string' || !d.channels[m.channelId] || typeof m.mimeType !== 'string') throw new Error('invalid media');
    for (const s of d.sent) if (!d.channels[s.channelId] || !Number.isSafeInteger(s.messageId) || !Array.isArray(s.callbacks) || !s.callbacks.every((v) => typeof v === 'string')) throw new Error('invalid sent message');
    for (const c of Object.values(d.channels)) if (c.channelSendUncertain !== undefined && typeof c.channelSendUncertain !== 'boolean') throw new Error('invalid channel echo fence');
    if (d.botAdmission !== undefined && (!d.botAdmission || !Number.isSafeInteger(d.botAdmission.ownerUserId) || d.botAdmission.ownerUserId < 1 || !['any', 'listed'].includes(d.botAdmission.mode))) throw new Error('invalid bot admission mode');
    if (d.botWake !== undefined && (!d.botWake || !Number.isSafeInteger(d.botWake.ownerUserId) || d.botWake.ownerUserId < 1 || !['any', 'listed'].includes(d.botWake.mode))) throw new Error('invalid bot wake mode');
    if (d.allowedBots !== undefined) {
      const b = d.allowedBots;
      if (!b || !Number.isSafeInteger(b.ownerUserId) || b.ownerUserId < 1 || !Array.isArray(b.ids) || b.ids.length > MAX_ALLOWED_BOTS || new Set(b.ids).size !== b.ids.length || b.ids.some((id) => !Number.isSafeInteger(id) || id < 1 || id === b.ownerUserId)) throw new Error('invalid owner bot allowlist');
    }
    if (d.groups && (!Number.isSafeInteger(d.groups.ownerUserId) || d.groups.ownerUserId < 1 || !Array.isArray(d.groups.chats) || d.groups.chats.length > MAX_GROUPS || new Set(d.groups.chats).size !== d.groups.chats.length || d.groups.chats.some((id) => !Number.isSafeInteger(id) || id >= 0))) throw new Error('invalid enrolled groups');
    if (d.groupCandidates && (!d.groups || !Array.isArray(d.groupCandidates) || d.groupCandidates.length > MAX_GROUP_CANDIDATES || new Set(d.groupCandidates.map((c) => c.chatId)).size !== d.groupCandidates.length || d.groupCandidates.some((c) => !Number.isSafeInteger(c.chatId) || c.chatId >= 0 || !['group', 'supergroup'].includes(c.type) || typeof c.title !== 'string' || c.title.length > 128 || !['creator', 'administrator', 'member', 'restricted', 'left', 'kicked'].includes(c.membershipStatus)))) throw new Error('invalid group candidates');
    if (d.knownMessages !== undefined) {
      if (!Array.isArray(d.knownMessages) || d.knownMessages.length > MAX_KNOWN_MESSAGES || d.knownMessages.some((m) => !d.channels[m.channelId] || !Number.isSafeInteger(m.messageId) || m.messageId < 1)) throw new Error('invalid known messages');
      if (new Set(d.knownMessages.map((m) => `${d.channels[m.channelId].chatId}:${m.messageId}`)).size !== d.knownMessages.length) throw new Error('ambiguous known message binding');
    }
    if (d.topicRequests !== undefined) {
      if (!Array.isArray(d.topicRequests) || d.topicRequests.length > MAX_TOPIC_REQUESTS || new Set(d.topicRequests.map((r) => r.requestId)).size !== d.topicRequests.length) throw new Error('invalid topic request ledger');
      for (const r of d.topicRequests) if (typeof r.requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(r.requestId) || !Number.isSafeInteger(r.chatId) || r.chatId === 0 || typeof r.anchorId !== 'string' || d.channels[r.anchorId]?.chatId !== r.chatId || typeof r.name !== 'string' || !r.name.length || [...r.name].length > 128 || r.icon_color !== undefined && ![7322096, 16766590, 13338331, 9367192, 16749490, 16478047].includes(r.icon_color) || r.icon_custom_emoji_id !== undefined && (typeof r.icon_custom_emoji_id !== 'string' || !r.icon_custom_emoji_id || r.icon_custom_emoji_id.length > 128) || !['pending', 'succeeded', 'uncertain', 'failed'].includes(r.status) || (r.status === 'succeeded' ? !r.channelId || !d.channels[r.channelId] || d.channels[r.channelId].chatId !== r.chatId || d.channels[r.channelId].threadId < 1 : r.channelId !== undefined)) throw new Error('invalid topic request');
    }
    if (d.managedBots !== undefined) this.validateManaged(d.managedBots);
    return d;
  }
  private validateManaged(m: ManagedBotsState): void {
    const bad = (): never => { throw new Error('invalid managed-bot state'); };
    if (!m || typeof m !== 'object' || !Array.isArray(m.bots) || m.bots.length > MAX_MANAGED_BOTS || !Number.isSafeInteger(m.denied) || m.denied < 0) bad();
    const i = m.intent;
    if (i !== undefined && (typeof i.id !== 'string' || !/^[0-9a-f]{12}$/.test(i.id) || typeof i.username !== 'string' || !MANAGED_USERNAME.test(i.username) || (i.name !== undefined && (typeof i.name !== 'string' || !i.name.length || [...i.name].length > 64 || /[\x00-\x1f\x7f]/.test(i.name))) || !Number.isSafeInteger(i.createdAt) || !Number.isSafeInteger(i.expiresAt) || i.expiresAt <= i.createdAt)) bad();
    if (new Set(m.bots.map((b) => b.botId)).size !== m.bots.length) bad();
    for (const b of m.bots) {
      if (!Number.isSafeInteger(b.botId) || b.botId < 1 || typeof b.username !== 'string' || b.username.length > 32 || (b.username !== '' && !MANAGED_USERNAME.test(b.username)) || !Number.isSafeInteger(b.creatorId) || b.creatorId < 1 || !(MANAGED_STATUSES as readonly string[]).includes(b.status) || !Number.isSafeInteger(b.firstSeenAt) || !Number.isSafeInteger(b.repeatCount) || b.repeatCount < 0) bad();
      if ((b.status === 'stored') !== (b.credential !== undefined) || (b.credential !== undefined && b.credential !== `${b.botId}.token`)) bad();
      if (b.reason !== undefined && (typeof b.reason !== 'string' || !/^[a-z0-9-]{1,64}$/.test(b.reason))) bad();
    }
  }
  save(): void {
    const body = JSON.stringify(this.data);
    if (Buffer.byteLength(body) > MAX_STATE_BYTES) throw new Error('state size ceiling reached; pending data retained on disk');
    const temporary = `${this.file}.tmp`;
    const fd = openSync(temporary, 'w', 0o600);
    try { writeFileSync(fd, body); fsyncSync(fd); } finally { closeSync(fd); }
    replace(temporary, this.file);
    if (WINDOWS) return;
    const directory = openSync(dirname(this.file), 'r');
    try { fsyncSync(directory); } finally { closeSync(directory); }
  }
  receipt(id: string, status: string): void {
    this.data.receipts.push({ id, status, at: Date.now() });
    this.data.receipts = this.data.receipts.slice(-2000);
  }
  rememberMedia(m: Media): void {
    this.data.media[m.uri] = m;
    const keys = Object.keys(this.data.media);
    for (const key of keys.slice(0, Math.max(0, keys.length - 2000))) delete this.data.media[key];
  }
  rememberMessage(m: MessageBinding): void {
    const chat = this.data.channels[m.channelId]?.chatId;
    if (!Number.isSafeInteger(chat) || !Number.isSafeInteger(m.messageId) || m.messageId < 1) throw new Error('invalid known message binding');
    const known = this.data.knownMessages ?? [];
    if (known.some((v) => v.messageId === m.messageId && this.data.channels[v.channelId]?.chatId === chat && v.channelId !== m.channelId)) throw new Error('conflicting known message binding');
    this.data.knownMessages = [...known.filter((v) => !(v.channelId === m.channelId && v.messageId === m.messageId)), { channelId: m.channelId, messageId: m.messageId }].slice(-MAX_KNOWN_MESSAGES);
  }
  sent(s: Sent): void {
    const previous = this.data.sent.find(v => v.channelId === s.channelId && v.messageId === s.messageId);
    if (s.reactionExcerpt === undefined && previous?.reactionExcerpt !== undefined) s = { ...s, reactionExcerpt: previous.reactionExcerpt };
    this.rememberMessage(s);
    this.data.sent = this.data.sent.filter((v) => !(v.channelId === s.channelId && v.messageId === s.messageId));
    this.data.sent.push(s);
    this.data.sent = this.data.sent.slice(-2000);
    this.save();
  }
  close(): void { rmSync(this.lock, { recursive: true, force: true }); }
}

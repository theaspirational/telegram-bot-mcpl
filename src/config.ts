import { readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import type { InlineKeyboardMarkup } from 'grammy/types';
import { DRAFT_STALE_MS, DRAFT_LIFETIME_MS } from './draft-limits.js';
import { WINDOWS } from './descriptor-path.js';

export interface BotMessagesConfig {
  allowedIds: Set<number>;
  minIntervalMs: number;
  hourlyCap: number;
  // Telegram does not nest replies; production relies on interval/cap, not depth.
  // This bound applies only where the update itself contains a nested chain.
  maxReplyDepth: number;
}
export const MAX_ALLOWED_BOTS = 64;
export interface Config {
  uploadRoot?: string;
  maxUploadBytes?: number;
  reactions?: { from: 'all' | 'owner'; wake: boolean };
  routingHeader?: boolean;
  messageForwarding?: boolean;
  decisionRecording?: 'off' | 'manual' | 'all';
  decisionAutoPin?: boolean;
  newTopics?: 'open' | 'closed';
  botWake?: 'any' | 'listed';
  /** True only for an explicitly supplied legacy environment setting. */
  botWakeExplicit?: boolean;
  botAdmission?: 'any' | 'listed';
  botMessages?: BotMessagesConfig;
  token: string;
  allowedChats: Set<number>;
  allowedUsers?: Set<number>;
  ownerUserId?: number;
  managedBots?: { credentialDir: string; intentTtlSeconds: number };
  stateFile: string;
  albumQuietMs: number;
  albumMaxMs: number;
  previewMs: number;
  draftStaleMs?: number;
  draftLifetimeMs?: number;
  maxMediaBytes: number;
  maxInlineBytes: number;
  mediaDir?: string;
  maxMediaTotalBytes: number;
  transcription?: string[];
  transcriptionTimeoutMs: number;
  defaultButtons?: InlineKeyboardMarkup;
}

function ids(value: string | undefined, name: string, positive = false): Set<number> {
  if (!value || !value.trim()) throw new Error(`${name} must be a non-empty comma-separated ID allow-list`);
  const values = value.split(',').map((s) => s.trim());
  if (values.some((s) => !/^-?[1-9]\d*$/.test(s) || !Number.isSafeInteger(Number(s)) || (positive && Number(s) < 1))) {
    throw new Error(`${name} contains an invalid ID`);
  }
  return new Set(values.map(Number));
}
function number(value: string | undefined, fallback: number, min: number, max: number, name: string): number {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer in [${min}, ${max}]`);
  return n;
}
// Only the new bot settings require canonical positive decimal integers.
function botNumber(value: string | undefined, fallback: number, min: number, max: number, name: string): number {
  if (value !== undefined && !/^[1-9]\d*$/.test(value)) throw new Error(`${name} must be a positive decimal integer without whitespace or leading zeros`);
  return number(value, fallback, min, max, name);
}
export function buttons(input: unknown): InlineKeyboardMarkup {
  if (!Array.isArray(input) || input.length < 1 || input.length > 8) throw new Error('buttons must contain 1-8 rows');
  let count = 0;
  const rows = input.map((row: unknown) => {
    if (!Array.isArray(row) || row.length < 1 || row.length > 8) throw new Error('each button row must contain 1-8 buttons');
    return row.map((b: unknown) => {
      if (!b || typeof b !== 'object') throw new Error('invalid button');
      const v = b as Record<string, unknown>;
      if (Object.keys(v).some((k) => !['text', 'callback_data'].includes(k)) || typeof v.text !== 'string' || !v.text.trim() || v.text.length > 100 || typeof v.callback_data !== 'string' || Buffer.byteLength(v.callback_data) < 1 || Buffer.byteLength(v.callback_data) > 64) throw new Error('buttons require text and callback_data (1-64 UTF-8 bytes), with no other fields');
      if (++count > 32) throw new Error('at most 32 buttons');
      return { text: v.text, callback_data: v.callback_data };
    });
  });
  return { inline_keyboard: rows };
}
function mediaDirectory(value: string): string {
  if (!isAbsolute(value) || value.includes('\0') || value.split('/').includes('..') || value !== resolve(value)) throw new Error('TELEGRAM_MEDIA_DIR must be a canonical absolute path');
  return value;
}
function credentialDirectory(value: string | undefined): string {
  if (value === undefined) throw new Error('TELEGRAM_MANAGED_BOT_CREDENTIAL_DIR is required when managed bots are enabled');
  canonicalDirectory(value, 'TELEGRAM_MANAGED_BOT_CREDENTIAL_DIR');
  return value;
}
function canonicalDirectory(value: string, name: string): void {
  if (!isAbsolute(value) || value.includes('\0') || value.split('/').includes('..') || value !== resolve(value)) throw new Error(`${name} must be a canonical absolute path`);
}
export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  for (const [key, values] of [['TELEGRAM_REACTIONS', ['off', 'on']], ['TELEGRAM_REACTIONS_FROM', ['all', 'owner']], ['TELEGRAM_REACTIONS_WAKE', ['on', 'off']]] as const) {
    if (env[key] !== undefined && !(values as readonly string[]).includes(env[key]!)) throw new Error(`invalid ${key}`);
  }
  if (env.TELEGRAM_ROUTING_HEADER !== undefined && !['on', 'off'].includes(env.TELEGRAM_ROUTING_HEADER)) throw new Error('TELEGRAM_ROUTING_HEADER must be on or off');
  const botWake = env.TELEGRAM_BOT_WAKE ?? (env.TELEGRAM_ALLOWED_BOT_IDS?.trim() ? 'listed' : 'any');
  const botAdmission = env.TELEGRAM_BOT_ADMISSION;
  if (botAdmission !== undefined && botAdmission !== 'any' && botAdmission !== 'listed') throw new Error('TELEGRAM_BOT_ADMISSION must be any or listed');
  if (botWake !== 'any' && botWake !== 'listed') throw new Error('TELEGRAM_BOT_WAKE must be any or listed');
  if (env.TELEGRAM_OWNER_USER_ID !== undefined && !/^[1-9]\d*$/.test(env.TELEGRAM_OWNER_USER_ID)) throw new Error('TELEGRAM_OWNER_USER_ID must be a positive numeric ID');
  if (env.TELEGRAM_NEW_TOPICS !== undefined && env.TELEGRAM_NEW_TOPICS !== 'open' && env.TELEGRAM_NEW_TOPICS !== 'closed') throw new Error('TELEGRAM_NEW_TOPICS must be open or closed');
  const managedFlag = env.TELEGRAM_MANAGED_BOTS;
  if (managedFlag !== undefined && managedFlag !== '0' && managedFlag !== '1') throw new Error('TELEGRAM_MANAGED_BOTS must be 0 or 1');
  if (managedFlag !== '1' && (env.TELEGRAM_MANAGED_BOT_CREDENTIAL_DIR !== undefined || env.TELEGRAM_MANAGED_BOT_INTENT_TTL_SECONDS !== undefined)) throw new Error('managed-bot settings require TELEGRAM_MANAGED_BOTS=1');
  let token = env.TELEGRAM_BOT_TOKEN;
  if (!token && env.TELEGRAM_BOT_TOKEN_FILE) {
    const stat = statSync(env.TELEGRAM_BOT_TOKEN_FILE);
    if (!stat.isFile() || (!WINDOWS && (stat.mode & 0o077) !== 0) || (process.getuid && stat.uid !== process.getuid())) throw new Error('bot token file must be owner-only and owned by the current user');
    token = readFileSync(env.TELEGRAM_BOT_TOKEN_FILE, 'utf8').trim();
  }
  if (!token || !/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) throw new Error('valid TELEGRAM_BOT_TOKEN or private TELEGRAM_BOT_TOKEN_FILE required');
  let transcription: string[] | undefined;
  if (env.TELEGRAM_TRANSCRIBE_COMMAND_JSON) {
    const v: unknown = JSON.parse(env.TELEGRAM_TRANSCRIBE_COMMAND_JSON);
    if (!Array.isArray(v) || !v.length || !v.every((s) => typeof s === 'string' && s.length > 0)) throw new Error('TELEGRAM_TRANSCRIBE_COMMAND_JSON must be a non-empty string argv array');
    transcription = v;
  }
  const botIds = env.TELEGRAM_ALLOWED_BOT_IDS;
  let botMessages: BotMessagesConfig | undefined;
  // Reuse the same loop settings for unlisted wakes and runtime first-add.
  if (botIds?.trim() || env.TELEGRAM_OWNER_USER_ID !== undefined || (botAdmission ?? botWake) === 'any') {
    if (botIds?.trim() && (botIds.length > 1087 || botIds.split(',').length > MAX_ALLOWED_BOTS)) throw new Error('TELEGRAM_ALLOWED_BOT_IDS allows at most 64 IDs');
    const allowedIds = botIds?.trim() ? ids(botIds, 'TELEGRAM_ALLOWED_BOT_IDS', true) : new Set<number>();
    if (botIds?.trim() && allowedIds.size !== botIds.split(',').length) throw new Error('TELEGRAM_ALLOWED_BOT_IDS contains duplicate IDs');
    botMessages = {
      allowedIds,
      minIntervalMs: botNumber(env.TELEGRAM_BOT_MIN_INTERVAL_MS, 10000, 1, 600000, 'TELEGRAM_BOT_MIN_INTERVAL_MS'),
      hourlyCap: botNumber(env.TELEGRAM_BOT_HOURLY_CAP, 30, 1, 1000, 'TELEGRAM_BOT_HOURLY_CAP'),
      maxReplyDepth: botNumber(env.TELEGRAM_BOT_MAX_REPLY_DEPTH, 3, 1, 8, 'TELEGRAM_BOT_MAX_REPLY_DEPTH'),
    };
  } else if (['TELEGRAM_BOT_MIN_INTERVAL_MS', 'TELEGRAM_BOT_HOURLY_CAP', 'TELEGRAM_BOT_MAX_REPLY_DEPTH'].some((key) => env[key] !== undefined)) {
    throw new Error('bot loop settings require TELEGRAM_ALLOWED_BOT_IDS');
  }
  const forwarding = env.TELEGRAM_MESSAGE_FORWARDING;
  if (forwarding !== undefined && forwarding !== '0' && forwarding !== '1') throw new Error('TELEGRAM_MESSAGE_FORWARDING must be 0 or 1');
  const config: Config = {
    ...(env.TELEGRAM_REACTIONS !== 'off' ? { reactions: { from: (env.TELEGRAM_REACTIONS_FROM ?? 'all') as 'all' | 'owner', wake: env.TELEGRAM_REACTIONS_WAKE === 'on' } } : {}),
    routingHeader: env.TELEGRAM_ROUTING_HEADER !== 'off',
    ...(forwarding !== '0' ? { messageForwarding: true } : {}),
    botWake,
    botWakeExplicit: env.TELEGRAM_BOT_WAKE !== undefined,
    ...(botAdmission !== undefined ? { botAdmission } : {}),
    ...(env.TELEGRAM_NEW_TOPICS !== undefined ? { newTopics: env.TELEGRAM_NEW_TOPICS } : {}),
    ...(botMessages ? { botMessages } : {}),
    token, allowedChats: ids(env.TELEGRAM_ALLOWED_CHAT_IDS, 'TELEGRAM_ALLOWED_CHAT_IDS'),
    ...(env.TELEGRAM_ALLOWED_USER_IDS !== undefined ? { allowedUsers: ids(env.TELEGRAM_ALLOWED_USER_IDS, 'TELEGRAM_ALLOWED_USER_IDS', true) } : {}),
    ...(env.TELEGRAM_OWNER_USER_ID !== undefined ? { ownerUserId: number(env.TELEGRAM_OWNER_USER_ID, 0, 1, Number.MAX_SAFE_INTEGER, 'TELEGRAM_OWNER_USER_ID') } : {}),
    stateFile: resolve(env.TELEGRAM_STATE_FILE || './telegram.state.json'),
    albumQuietMs: number(env.TELEGRAM_ALBUM_QUIET_MS, 800, 20, 10000, 'TELEGRAM_ALBUM_QUIET_MS'),
    albumMaxMs: 5000,
    previewMs: number(env.TELEGRAM_PREVIEW_MS, 900, 50, 10000, 'TELEGRAM_PREVIEW_MS'),
    draftStaleMs: number(env.TELEGRAM_DRAFT_STALE_MS, DRAFT_STALE_MS, 1000, 120000, 'TELEGRAM_DRAFT_STALE_MS'),
    draftLifetimeMs: number(env.TELEGRAM_DRAFT_LIFETIME_MS, DRAFT_LIFETIME_MS, 1000, 600000, 'TELEGRAM_DRAFT_LIFETIME_MS'),
    ...(env.TELEGRAM_UPLOAD_ROOT !== undefined ? { uploadRoot: resolve(env.TELEGRAM_UPLOAD_ROOT) } : {}),
    maxUploadBytes: number(env.TELEGRAM_MAX_UPLOAD_BYTES, 20 * 1024 * 1024, 1, 50_000_000, 'TELEGRAM_MAX_UPLOAD_BYTES'),
    maxMediaBytes: number(env.TELEGRAM_MAX_MEDIA_BYTES, 20 * 1024 * 1024, 1024, 20 * 1024 * 1024, 'TELEGRAM_MAX_MEDIA_BYTES'),
    maxInlineBytes: number(env.TELEGRAM_MAX_INLINE_BYTES, 8 * 1024 * 1024, 1024, 20 * 1024 * 1024, 'TELEGRAM_MAX_INLINE_BYTES'),
    ...(env.TELEGRAM_MEDIA_DIR !== undefined ? { mediaDir: mediaDirectory(env.TELEGRAM_MEDIA_DIR) } : {}),
    maxMediaTotalBytes: number(env.TELEGRAM_MAX_MEDIA_TOTAL_BYTES, 1024 * 1024 * 1024, 20 * 1024 * 1024, 64 * 1024 * 1024 * 1024, 'TELEGRAM_MAX_MEDIA_TOTAL_BYTES'),
    transcription, transcriptionTimeoutMs: number(env.TELEGRAM_TRANSCRIBE_TIMEOUT_MS, 120000, 100, 600000, 'TELEGRAM_TRANSCRIBE_TIMEOUT_MS'),
    ...(managedFlag === '1' ? { managedBots: { credentialDir: credentialDirectory(env.TELEGRAM_MANAGED_BOT_CREDENTIAL_DIR), intentTtlSeconds: number(env.TELEGRAM_MANAGED_BOT_INTENT_TTL_SECONDS, 1800, 60, 86400, 'TELEGRAM_MANAGED_BOT_INTENT_TTL_SECONDS') } } : {}),
    ...(env.TELEGRAM_DEFAULT_BUTTONS_JSON ? { defaultButtons: buttons(JSON.parse(env.TELEGRAM_DEFAULT_BUTTONS_JSON)) } : {}),
  };
  const decisionMode = env.TELEGRAM_DECISION_RECORDING ?? 'all';
  const decisionPin = env.TELEGRAM_DECISION_AUTO_PIN ?? (decisionMode === 'off' ? '0' : '1');
  if (!['off', 'manual', 'all'].includes(decisionMode)) throw new Error('TELEGRAM_DECISION_RECORDING must be off, manual or all');
  if (!['0', '1'].includes(decisionPin) || decisionPin === '1' && decisionMode === 'off') throw new Error('TELEGRAM_DECISION_AUTO_PIN requires enabled decision recording and must be 0 or 1');
  if (decisionMode !== 'off') config.decisionRecording = decisionMode as 'manual' | 'all';
  if (decisionPin === '1') config.decisionAutoPin = true;
  validateOwnerConfig(config);
  return config;
}
function overlaps(a: string, b: string): boolean { const r = relative(a, b); return r === '' || (!r.startsWith('..') && !isAbsolute(r)); }
export function validateManagedConfig(config: Config): void {
  const m = config.managedBots;
  if (!m) return;
  if (config.ownerUserId === undefined) throw new Error('managed bots require owner enrollment');
  canonicalDirectory(m.credentialDir, 'TELEGRAM_MANAGED_BOT_CREDENTIAL_DIR');
  if (!Number.isSafeInteger(m.intentTtlSeconds) || m.intentTtlSeconds < 60 || m.intentTtlSeconds > 86400) throw new Error('managed-bot intent TTL must be 60-86400 seconds');
  for (const other of [config.mediaDir, dirname(config.stateFile)]) if (other !== undefined && (overlaps(m.credentialDir, other) || overlaps(other, m.credentialDir))) throw new Error('managed-bot credential directory must not overlap the media or state directory');
}
export function validateOwnerConfig(config: Config): void {
  if (config.reactions !== undefined && (!config.reactions || !['all', 'owner'].includes(config.reactions.from) || typeof config.reactions.wake !== 'boolean' || config.reactions.from === 'owner' && config.ownerUserId === undefined)) throw new Error('invalid reaction settings; owner filtering requires configured owner');
  if (config.messageForwarding !== undefined && typeof config.messageForwarding !== 'boolean') throw new Error('invalid TELEGRAM_MESSAGE_FORWARDING');
  if (config.decisionRecording !== undefined && !['off', 'manual', 'all'].includes(config.decisionRecording)) throw new Error('invalid TELEGRAM_DECISION_RECORDING');
  if (config.decisionAutoPin !== undefined && typeof config.decisionAutoPin !== 'boolean' || config.decisionAutoPin && (!config.decisionRecording || config.decisionRecording === 'off')) throw new Error('invalid TELEGRAM_DECISION_AUTO_PIN');
  if (config.botAdmission !== undefined && !['any', 'listed'].includes(config.botAdmission)) throw new Error('TELEGRAM_BOT_ADMISSION must be any or listed');
  if (config.botWake !== undefined && config.botWake !== 'any' && config.botWake !== 'listed') throw new Error('TELEGRAM_BOT_WAKE must be any or listed');
  if (config.newTopics !== undefined && config.newTopics !== 'open' && config.newTopics !== 'closed') throw new Error('TELEGRAM_NEW_TOPICS must be open or closed');
  const owner = config.ownerUserId;
  if (owner !== undefined && (!Number.isSafeInteger(owner) || owner < 1 || config.allowedChats.size !== 1 || !config.allowedChats.has(owner) || config.allowedUsers?.size !== 1 || !config.allowedUsers.has(owner))) {
    throw new Error('owner enrollment requires positive TELEGRAM_OWNER_USER_ID and owner-only TELEGRAM_ALLOWED_CHAT_IDS/TELEGRAM_ALLOWED_USER_IDS');
  }
  const b = config.botMessages;
  if (b && (!(b.allowedIds instanceof Set) || b.allowedIds.size > MAX_ALLOWED_BOTS || [...b.allowedIds].some((id) => !Number.isSafeInteger(id) || id < 1 || id === owner) || !Number.isSafeInteger(b.minIntervalMs) || b.minIntervalMs < 1 || b.minIntervalMs > 600000 || !Number.isSafeInteger(b.hourlyCap) || b.hourlyCap < 1 || b.hourlyCap > 1000 || !Number.isSafeInteger(b.maxReplyDepth) || b.maxReplyDepth < 1 || b.maxReplyDepth > 8)) throw new Error('invalid bot-message configuration (IDs must exclude TELEGRAM_OWNER_USER_ID)');
  validateManagedConfig(config);
}

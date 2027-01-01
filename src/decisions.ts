import type { ForwardState } from './forwarding.js';
import { createHash, randomBytes } from 'node:crypto';
import type { InlineKeyboardMarkup } from 'grammy/types';
import { messageEdit, type MessageEdit } from './message-edit.js';
import type { Data, Store } from './state.js';

export const DECISION_PREFIX = 'mcpl:decision:v1:';
export const DECISION_LIMITS = { records: 256, bytes: 8 * 1024 * 1024, recordBytes: 256 * 1024, lifetime: 7 * 86400000, outbox: 1000, tombstones: 2000 };
// A notice the host does not take is repeated after 2 s, 4 s, ... 5 min, and given up after 20 attempts.
export const DECISION_RETRY = { first: 2000, max: 300000, attempts: 20 };
export const DECISION_CODES = ['render-unsupported', 'text-too-long', 'enrollment-skipped', 'edit-rejected', 'edit-rate-limited', 'edit-uncertain', 'policy-cancelled', 'pin-failed', 'restore-unavailable'] as const;
export type DecisionCode = typeof DECISION_CODES[number];
const DECISION_HINTS: Record<DecisionCode, string> = {
  'render-unsupported': 'Use balanced formatting and put literal <...> in backticks; check callback buttons.',
  'text-too-long': 'Shorten the message to leave room for the decision record.',
  'enrollment-skipped': 'Decision storage capacity is unavailable; check enrollment before relying on recording.',
  'edit-rejected': 'Telegram refused the edit; inspect the message before retrying.',
  'edit-rate-limited': 'Telegram rate-limited the edit; no automatic retry was made.',
  'edit-uncertain': 'The edit may have applied; inspect Telegram before retrying.',
  'policy-cancelled': 'Decision grants or channel policy are unavailable or changed; check authorization.',
  'pin-failed': 'The pin update failed; check pin permissions and the message.',
  'restore-unavailable': 'The retained decision cannot be restored; inspect the message.',
};
export function decisionFailure(code: DecisionCode): string {
  return `Telegram decision update failed (${code}). ${DECISION_HINTS[code]}`;
}
export interface DecisionRecord {
  channelId: string; messageId: number; botId: number; chatId: number; threadId: number;
  enrolled: boolean; agentEditPending?: true;
  source: MessageEdit; markup: InlineKeyboardMarkup; generation: string; token?: string;
  phase: 'source' | 'open' | 'decided' | 'uncertain'; chosen?: string;
  created: number; expires: number; touched: number; lastUpdate: number;
  operation?: { updateId: number; kind: 'choice' | 'restore'; token?: string; state: 'submitted' | 'confirmed' | 'failed' };
  pin: 'none' | 'confirmed' | 'uncertain' | 'manual';
}
export interface DecisionAdmission { channelId: string; messageId: number; generation: string; kind: 'choice' | 'restore' | 'expired'; }
interface Tombstone { enabledAtSend: true; channelId: string; messageId: number; generation: string; hash: string; choiceHashes?: string[]; }
export interface DecisionStatus { id: string; channelId: string; messageId: number; operationId: string; code: DecisionCode; afterUpdate?: number; nextAttempt: number; attempts?: number; }
export interface DecisionState { forwarding?: ForwardState; records: DecisionRecord[]; tombstones: Tombstone[]; outbox: DecisionStatus[]; }
export class DecisionError extends Error { constructor(readonly code: DecisionCode) { super(decisionFailure(code)); } }
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
// Include the new metadata in the existing callback queue, conservatively counting
// its JSON property wrapper too; the original Telegram update is not decision state.
const decisionBytes = (s: DecisionState, d: Data, forwarding = false) => bytes(s) + d.pending.reduce((sum,p) => sum + (p.decisionAdmission === undefined ? 0 : bytes({decisionAdmission:p.decisionAdmission})) + (!forwarding || p.forwardAdmission === undefined ? 0 : bytes({forwardAdmission:p.forwardAdmission})),0);
const opaque = () => randomBytes(16).toString('base64url');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const key = (r: {channelId: string; messageId: number}) => `${r.channelId}/${r.messageId}`;

/** Labels have a literal, reversible display convention; never interpret them as markup. */
export function decisionLabel(value: string): string {
  return value.replace(/[\\\[\]\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, c => c === '\\' || c === '[' || c === ']' ? `\\${c}` : `\\u{${c.codePointAt(0)!.toString(16)}}`);
}
export function decisionKeyboard(markup: InlineKeyboardMarkup | undefined): InlineKeyboardMarkup {
  if (!markup || markup.force_reply || !markup.inline_keyboard.length || markup.inline_keyboard.length > 8) throw new DecisionError('render-unsupported');
  const seen = new Set<string>();
  for (const row of markup.inline_keyboard) {
    if (!row.length || row.length > 8) throw new DecisionError('render-unsupported');
    for (const b of row) {
      if (Object.keys(b).some(k => !['text','callback_data','style','icon_custom_emoji_id'].includes(k)) || !('callback_data' in b) || typeof b.callback_data !== 'string' || Buffer.byteLength(b.callback_data) < 1 || Buffer.byteLength(b.callback_data) > 64 || b.callback_data.startsWith(DECISION_PREFIX) || seen.has(b.callback_data) || typeof b.text !== 'string' || !b.text.trim() || b.text.length > 100) throw new DecisionError('render-unsupported');
      seen.add(b.callback_data);
    }
  }
  return structuredClone(markup);
}
export function decisionSource(content: MessageEdit, response?: unknown): MessageEdit {
  const { reply_markup: _markup, ...source } = structuredClone(content);
  if (source.parse_mode) {
    const m = response as {text?: unknown; entities?: unknown} | undefined;
    if (typeof m?.text !== 'string') throw new DecisionError('render-unsupported');
    try { return messageEdit({ text: m.text, entities: m.entities ?? [], ...(source.link_preview_options ? { link_preview_options: source.link_preview_options } : {}) }, 'private', '\0unavailable-token\0'); }
    catch { throw new DecisionError('render-unsupported'); }
  }
  if ((!source.rich_message && source.text === undefined) || source.text !== undefined && source.rich_message) throw new DecisionError('render-unsupported');
  return source;
}
function htmlEscape(s: string): string { return s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'); }
/** Conservative boundary recognizer, not a rich-block converter. Reject anything unprovable. */
function safeBoundary(source: string, markdown: boolean): void {
  if (/\r/.test(source)) throw new DecisionError('render-unsupported');
  const stack: string[] = [];
  let rest = source;
  let unmatchedTicks = false;
  // Fence bodies are opaque; closing fences must be standalone and at least as long.
  if (markdown) {
    let fence: string | undefined;
    const lines: string[] = [];
    for (const line of source.split('\n')) {
      const match = /^ {0,3}(`{3,}|~{3,})([^`]*)$/.exec(line);
      if (fence) { if (match && match[1][0] === fence[0] && match[1].length >= fence.length && !match[2].trim()) fence = undefined; lines.push(''); }
      else if (match) { fence = match[1]; lines.push(''); }
      else lines.push(line);
    }
    if (fence) throw new DecisionError('render-unsupported');
    // Only single-line code spans are opaque. Match equal-length runs within
    // each line so ticks in different Markdown blocks cannot hide real markup.
    // Escapes apply to openers, not inside code. First find candidate spans.
    rest = lines.map(line => {
      const runs = /`+/g;
      let opener: RegExpExecArray | null;
      while ((opener = runs.exec(line))) {
        let slashes = 0;
        for (let i = opener.index - 1; i >= 0 && line[i] === '\\'; i--) slashes++;
        if (slashes % 2) {
          if (opener[0].length === 1) continue;
          // A backslash escapes only the first tick, not the remaining run.
          opener[0] = opener[0].slice(1); opener.index++;
        }
        const afterOpener = runs.lastIndex;
        let closer: RegExpExecArray | null;
        do { closer = runs.exec(line); } while (closer && closer[0].length !== opener[0].length);
        if (!closer) {
          // Leave unmatched runs and their following text visible to all scans,
          // but refuse the whole message even if tags/brackets/math balance.
          unmatchedTicks = true; runs.lastIndex = afterOpener; continue;
        }
        line = line.slice(0, opener.index) + ' '.repeat(runs.lastIndex - opener.index) + line.slice(runs.lastIndex);
      }
      return line;
    }).join('\n');
    // A raw '<' outside spans makes inline opacity unprovable (e.g. HTML
    // blocks do not recognize code spans). In that case keep the original
    // unfenced text for ALL strict checks, exactly as before inline blanking.
    if (rest.includes('<')) rest = lines.join('\n');
    // Unfinished inline constructs must not absorb a new block. This deliberately
    // declines ambiguous markdown rather than silently appending into code/math.
    const withoutEscapes = rest.replace(/\\./g, '');
    let math: string | undefined;
    for (const marker of withoutEscapes.match(/\$+/g) ?? []) {
      if (math === undefined) math = marker;
      else if (math === marker) math = undefined;
      else throw new DecisionError('render-unsupported');
    }
    if (math) throw new DecisionError('render-unsupported');
    let brackets = 0;
    for (const c of withoutEscapes) { if (c === '[') brackets++; if (c === ']') brackets--; if (brackets < 0) throw new DecisionError('render-unsupported'); }
    if (brackets) throw new DecisionError('render-unsupported');
  }
  // Native rich Markdown is sent unchanged, with no local converter proving
  // raw tags literal. Only blank inline spans when no raw '<' remains outside
  // them; HTML format always keeps strict checks everywhere.
  if (/<!--|<!|<\?/.test(rest)) throw new DecisionError('render-unsupported');
  const tags = /<\/?([a-z][a-z0-9-]*)(?:\s+[a-z0-9_-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s<>]+))?)*\s*\/?>/gi;
  let end = 0; let m: RegExpExecArray | null;
  while ((m = tags.exec(rest))) {
    if (rest.slice(end, m.index).includes('<')) throw new DecisionError('render-unsupported');
    end = tags.lastIndex;
    const name = m[1].toLowerCase();
    if (m[0].startsWith('</')) { if (stack.pop() !== name) throw new DecisionError('render-unsupported'); }
    else if (!m[0].endsWith('/>') && !['br', 'hr', 'img', 'input', 'tg-map'].includes(name)) stack.push(name);
  }
  if (unmatchedTicks || stack.length || rest.slice(end).includes('<') || /\\$/.test(source)) throw new DecisionError('render-unsupported');
}
export function renderDecision(source: MessageEdit, markup: InlineKeyboardMarkup, chosen?: string): MessageEdit {
  const result = structuredClone(source);
  if (chosen === undefined) return result;
  const labels = markup.inline_keyboard.flat().map(b => decisionLabel(b.text));
  const button = markup.inline_keyboard.flat().find(b => 'callback_data' in b && b.callback_data === chosen);
  if (!button) throw new DecisionError('render-unsupported');
  const suffix = `____\noptions: ${labels.map(l => `[${l}]`).join(', ')}\nchosen: [${decisionLabel(button.text)}]`;
  if (result.rich_message) {
    const r = result.rich_message;
    const markdown = 'markdown' in r;
    const original = markdown ? r.markdown : r.html;
    safeBoundary(original, markdown);
    const combined = `${original}\n\n<pre>${htmlEscape(suffix)}</pre>`;
    if ([...combined].length > 32768) throw new DecisionError('text-too-long');
    result.rich_message = markdown ? { ...r, markdown: combined } : { ...r, html: combined };
  } else if (typeof result.text === 'string' && !result.parse_mode) {
    result.text += `\n\n${suffix}`;
    if ([...result.text].length > 4096) throw new DecisionError('text-too-long');
    // Keep all original UTF-16 entity offsets. Generated text is never parsed.
    result.entities = result.entities ?? [];
  } else throw new DecisionError('render-unsupported');
  if (bytes(result) > DECISION_LIMITS.recordBytes - 16384) throw new DecisionError('text-too-long');
  return result;
}
export function preflightDecision(source: MessageEdit, markup: InlineKeyboardMarkup): void {
  decisionKeyboard(markup);
  for (const b of markup.inline_keyboard.flat()) if ('callback_data' in b) renderDecision(source, markup, b.callback_data);
}

/** Optional state is validated without populating it, preserving legacy snapshots. */
export function validateDecisions(s: DecisionState, data: Data, forwarding = false): void {
  const bad = (): never => { throw new Error('invalid decision state'); };
  if (!s || !Array.isArray(s.records) || s.records.length > DECISION_LIMITS.records || !Array.isArray(s.tombstones) || s.tombstones.length > DECISION_LIMITS.tombstones || !Array.isArray(s.outbox) || s.outbox.length > DECISION_LIMITS.outbox || decisionBytes(s, data, forwarding) > DECISION_LIMITS.bytes) bad();
  const binding = (r: {channelId: string; messageId: number}) => typeof r.channelId === 'string' && Number.isSafeInteger(r.messageId) && r.messageId > 0 && !!data.channels[r.channelId] && data.sent.filter(v => v.messageId === r.messageId && data.channels[v.channelId]?.chatId === data.channels[r.channelId].chatId).length === 1 && data.sent.some(v => key(v) === key(r));
  if (new Set(s.records.map(key)).size !== s.records.length || new Set(s.outbox.map(v => v.id)).size !== s.outbox.length) bad();
  for (const r of s.records) {
    const c = data.channels[r.channelId];
    if (!binding(r) || !Number.isSafeInteger(r.botId) || r.botId < 1 || r.botId !== data.botId || r.channelId !== `telegram:${r.botId}:${r.chatId}:${r.threadId}` || r.chatId !== c.chatId || r.threadId !== c.threadId || typeof r.enrolled !== 'boolean' || r.agentEditPending !== undefined && r.agentEditPending !== true || bytes(r) > DECISION_LIMITS.recordBytes || !/^[\w-]{22}$/.test(r.generation) || r.token !== undefined && !/^[\w-]{22}$/.test(r.token) || !['source', 'open', 'decided', 'uncertain'].includes(r.phase) || !['none', 'confirmed', 'uncertain', 'manual'].includes(r.pin) || !Number.isSafeInteger(r.created) || !Number.isSafeInteger(r.expires) || r.expires !== r.created + DECISION_LIMITS.lifetime || !Number.isSafeInteger(r.touched) || !Number.isSafeInteger(r.lastUpdate) || r.lastUpdate < -1) bad();
    try { messageEdit({text:'snapshot',reply_markup:r.markup}, c.kind, '\0unavailable-token\0'); const source = messageEdit(r.source as Record<string, unknown>, c.kind, '\0unavailable-token\0'); if (source.reply_markup || source.parse_mode) bad(); decisionSource(source); if (r.enrolled) preflightDecision(source, r.markup); }
    catch { bad(); }
    if (r.chosen !== undefined && !r.markup.inline_keyboard.flat().some(b => 'callback_data' in b && b.callback_data === r.chosen)) bad();
    if (['open','decided'].includes(r.phase) && !r.enrolled || r.phase === 'source' && r.enrolled) bad();
    if (r.phase === 'decided' && (!r.token || r.chosen === undefined)) bad();
    if (r.operation && (!Number.isSafeInteger(r.operation.updateId) || r.operation.updateId < 0 || !['choice', 'restore'].includes(r.operation.kind) || r.operation.token !== undefined && !/^[\w-]{22}$/.test(r.operation.token) || !['submitted', 'confirmed', 'failed'].includes(r.operation.state))) bad();
  }
  for (const t of s.tombstones) if (t.enabledAtSend !== true || !binding(t) || !/^[\w-]{22}$/.test(t.generation) || !/^[a-f0-9]{64}$/.test(t.hash) || t.choiceHashes !== undefined && (!Array.isArray(t.choiceHashes) || t.choiceHashes.length > 64 || t.choiceHashes.some(h => !/^[a-f0-9]{64}$/.test(h)) || new Set(t.choiceHashes).size !== t.choiceHashes.length)) bad();
  for (const o of s.outbox) if (typeof o.id !== 'string' || o.id.length > 250 || !data.channels[o.channelId] || !Number.isSafeInteger(o.messageId) || typeof o.operationId !== 'string' || o.operationId.length > 150 || !DECISION_CODES.includes(o.code) || !Number.isFinite(o.nextAttempt) || o.nextAttempt < 0 || o.attempts !== undefined && (!Number.isSafeInteger(o.attempts) || o.attempts < 0) || o.afterUpdate !== undefined && !Number.isSafeInteger(o.afterUpdate)) bad();
}

export class Decisions {
  constructor(private store: Store, private now = Date.now, private admitted: (channelId: string) => boolean = () => true, private forwarding = false, private logCode: (code: DecisionCode) => void = () => {}, private granted: () => boolean = () => true) {
    // Off must retain the baseline Store's treatment of unknown optional fields.
    // This component exists only when recording is enabled.
    const d = store.data;
    if (decisionBytes(d.decisions ?? {records:[],tombstones:[],outbox:[]},d,this.forwarding) > DECISION_LIMITS.bytes) throw new Error('decision state ceiling reached');
    if (d.decisions !== undefined) {
      // Older snapshots accepted detached only for non-enrolled sources.
      // Normalize on enabled load; off leaves optional state uninterpreted.
      if (Array.isArray(d.decisions?.records)) for (const r of d.decisions.records) if (r && (r.phase as string) === 'detached') r.phase = 'source';
      validateDecisions(d.decisions, d, this.forwarding);
    }
    for (const p of d.pending) if (p.decisionAdmission !== undefined) {
      const a = p.decisionAdmission;
      const cb = 'callback_query' in p.update ? p.update.callback_query : undefined;
      const c = a && d.channels[a.channelId];
      if (!c || !cb?.message || cb.message.chat.id !== c.chatId || cb.message.message_id !== a.messageId || ('message_thread_id' in cb.message && cb.message.message_thread_id !== undefined && cb.message.message_thread_id !== c.threadId)) throw new Error('conflicting decision admission');
      if (a.kind === 'expired' ? a.generation !== 'expired' : !/^[\w-]{22}$/.test(a.generation)) throw new Error('invalid decision admission generation');
      if (!a || typeof a.channelId !== 'string' || !Number.isSafeInteger(a.messageId) || a.messageId < 1 || typeof a.generation !== 'string' || !['choice', 'restore', 'expired'].includes(a.kind) || !('callback_query' in p.update)) throw new Error('invalid decision admission');
    }
  }
  private get state(): DecisionState { return this.store.data.decisions ??= { records: [], tombstones: [], outbox: [] }; }
  get records(): DecisionRecord[] { return this.store.data.decisions?.records ?? []; }
  get outbox(): DecisionStatus[] { return this.store.data.decisions?.outbox ?? []; }
  owned(channelId: string, messageId: number): boolean {
    const data = this.store.data; const c = data.channels[channelId];
    const sent = data.sent.filter(s => s.messageId === messageId && data.channels[s.channelId]?.chatId === c?.chatId);
    return !!c && this.admitted(channelId) && !c.topicDeleted && sent.length === 1 && sent[0].channelId === channelId && channelId === `telegram:${data.botId}:${c.chatId}:${c.threadId}`;
  }
  prune(): void {
    const s = this.store.data.decisions; if (!s) return;
    for (const r of [...s.records]) if (!this.owned(r.channelId, r.messageId) || r.expires <= this.now()) this.remove(r);
    s.tombstones = s.tombstones.filter(t => this.owned(t.channelId, t.messageId)).slice(-DECISION_LIMITS.tombstones);
    s.outbox = s.outbox.filter(o => this.admitted(o.channelId) && !!this.store.data.channels[o.channelId] && !this.store.data.channels[o.channelId].topicDeleted);
  }
  private remove(r: DecisionRecord, preserveChoices = false): void {
    const s = this.state;
    s.records = s.records.filter(v => v !== r);
    if (r.operation?.token && r.operation.token !== r.token) { const pending = r.operation.token; r.operation.token = undefined; this.remove({ ...r, token: pending }); }
    if (r.token && this.owned(r.channelId, r.messageId)) s.tombstones = [...s.tombstones.filter(t => !(key(t) === key(r) && t.hash === hash(r.token!))), { enabledAtSend: true as const, channelId: r.channelId, messageId: r.messageId, generation: r.generation, hash: hash(r.token), ...(preserveChoices && r.enrolled && r.chosen !== undefined ? {choiceHashes:r.markup.inline_keyboard.flat().flatMap(b => 'callback_data' in b ? [hash(b.callback_data)] : [])} : {}) }].slice(-DECISION_LIMITS.tombstones);
  }
  private trimTombstones(additional = 0): void {
    const s = this.state;
    while (s.tombstones.length && decisionBytes(s,this.store.data,this.forwarding) + additional + s.records.length * 2048 > DECISION_LIMITS.bytes) s.tombstones.shift();
  }
  get(channelId: string, messageId: number): DecisionRecord | undefined { this.prune(); return this.records.find(r => r.channelId === channelId && r.messageId === messageId); }
  private evictOne(): boolean {
    const candidate = [...this.state.records].sort((a,b) => Number(a.enrolled) - Number(b.enrolled) || (!a.enrolled ? a.touched - b.touched : a.created - b.created))[0];
    if (!candidate) return false;
    this.remove(candidate,true); this.trimTombstones(); return true;
  }
  bound(): void {
    this.prune(); const s = this.state;
    while (decisionBytes(s,this.store.data,this.forwarding) + s.records.length * 2048 > DECISION_LIMITS.bytes) {
      if (!this.evictOne()) {
        this.trimTombstones();
        if (decisionBytes(s,this.store.data,this.forwarding) + s.records.length * 2048 > DECISION_LIMITS.bytes) throw new DecisionError('enrollment-skipped');
      }
    }
  }
  capacity(additional: number): void {
    this.prune();
    const s = this.state;
    if (additional > DECISION_LIMITS.recordBytes || s.outbox.length + s.records.length >= DECISION_LIMITS.outbox) throw new DecisionError('enrollment-skipped');
    while (s.records.length >= DECISION_LIMITS.records || decisionBytes(s,this.store.data,this.forwarding) + additional + (s.records.length + 1) * 2048 + 16384 > DECISION_LIMITS.bytes) {
      if (!this.evictOne()) {
        this.trimTombstones(additional + 2048 + 16384);
        if (decisionBytes(s,this.store.data,this.forwarding) + additional + 2048 + 16384 > DECISION_LIMITS.bytes) throw new DecisionError('enrollment-skipped');
      }
    }
  }
  capture(channelId: string, messageId: number, source: MessageEdit, markup: InlineKeyboardMarkup, manage: boolean, previous?: DecisionRecord): DecisionRecord {
    const c = this.store.data.channels[channelId];
    if (!this.owned(channelId, messageId)) throw new DecisionError('restore-unavailable');
    const conflicting = this.records.find(r => r.channelId === channelId && r.messageId === messageId && r !== previous);
    if (conflicting) { conflicting.phase = 'uncertain'; this.store.save(); throw new DecisionError('edit-uncertain'); }
    if (manage) preflightDecision(source, markup);
    const now = this.now();
    const r: DecisionRecord = { enrolled: manage, channelId, messageId, botId: this.store.data.botId!, chatId: c.chatId, threadId: c.threadId, source: structuredClone(source), markup: structuredClone(markup), generation: opaque(), phase: manage ? 'open' : 'source', created: previous?.created ?? now, expires: previous?.expires ?? now + DECISION_LIMITS.lifetime, touched: now, lastUpdate: -1, pin: previous?.pin ?? 'none' };
    // Capacity may prune/evict before rejecting. Keep the original record objects
    // (including in-flight operations) and roll back all admission-side mutations.
    const before = this.store.data.decisions;
    const snapshot = before && { ...before, records: [...before.records], tombstones: before.tombstones.map(t => ({ ...t })) };
    const operations = this.records.filter(v => v.operation).map(v => ({ record: v, operation: { ...v.operation! } }));
    try {
      if (previous) this.remove(previous);
      // A confirmed explicit replacement supersedes evicted original actions, too.
      for (const t of this.state.tombstones) if (key(t) === key(r)) delete t.choiceHashes;
      this.capacity(bytes(r));
    } catch (e) {
      if (before && snapshot) Object.assign(before, snapshot);
      if (before) this.store.data.decisions = before; else delete this.store.data.decisions;
      for (const v of operations) v.record.operation = v.operation;
      throw e;
    }
    this.state.records.push(r); this.store.save(); return r;
  }
  admission(channelId: string, messageId: number, data: string): DecisionAdmission | undefined {
    if (!this.owned(channelId, messageId)) return;
    const r = this.get(channelId, messageId);
    if (r && r.enrolled) {
      if ((r.token && data === DECISION_PREFIX + r.token || r.phase === 'uncertain' && r.operation?.token && data === DECISION_PREFIX + r.operation.token) && ['decided','uncertain'].includes(r.phase)) return { channelId, messageId, generation:r.generation, kind:'restore' };
      if (r.markup.inline_keyboard.flat().some(b => 'callback_data' in b && b.callback_data === data)) return { channelId, messageId, generation:r.generation, kind:'choice' };
    }
    if (this.store.data.sent.some(s => s.channelId === channelId && s.messageId === messageId && s.callbacks.includes(data))) return;
    const evicted = !r && this.state.tombstones.find(t => t.channelId === channelId && t.messageId === messageId && t.choiceHashes?.includes(hash(data)));
    if (evicted) return { channelId, messageId, generation:evicted.generation, kind:'choice' };
    if (data.startsWith(DECISION_PREFIX) && this.state.tombstones.some(t => t.channelId === channelId && t.messageId === messageId && t.hash === hash(data.slice(DECISION_PREFIX.length)))) return { channelId, messageId, generation:'expired', kind:'expired' };
  }
  begin(r: DecisionRecord, updateId: number, kind: 'choice' | 'restore', token?: string): void {
    r.lastUpdate = updateId; r.touched = this.now(); r.operation = { updateId, kind, ...(token ? {token} : {}), state:'submitted' };
    this.store.save(); // Never submit a UI operation before this durable intent.
  }
  newToken(): string { return opaque(); }
  restart(): void {
    this.prune();
    for (const r of this.records) if (r.agentEditPending) { r.phase = 'uncertain'; delete r.agentEditPending; this.status(r.channelId, r.messageId, 'agent-edit', 'edit-uncertain'); }
    for (const r of this.records) if (r.operation?.state === 'submitted') { r.phase = 'uncertain'; r.operation.state = 'failed'; this.status(r.channelId, r.messageId, `update:${r.operation.updateId}`, 'edit-uncertain', r.operation.kind === 'choice' ? r.operation.updateId : undefined); }
  }
  status(channelId: string, messageId: number, operationId: string, code: DecisionCode, afterUpdate?: number): void {
    const s = this.state; const id = `decision:${channelId}:${messageId}:${operationId}`;
    if (s.outbox.some(o => o.id === id)) return;
    this.logCode(code);
    // Without the decisions grant every message with buttons fails to enroll, and no notice about it can be delivered.
    if (operationId === 'enrollment' && !this.granted()) return;
    // Another failure from one message cannot consume a different enrolled
    // question's reserved slot, even if its own earlier diagnostic was rejected.
    const unfilled = s.records.filter(r => !(r.channelId === channelId && r.messageId === messageId) && !s.outbox.some(o => o.channelId === r.channelId && o.messageId === r.messageId)).length;
    if (s.outbox.length + 1 + unfilled > DECISION_LIMITS.outbox) return;
    const candidate = { id, channelId, messageId, operationId, code, ...(afterUpdate === undefined ? {} : {afterUpdate}), nextAttempt:0 };
    if (decisionBytes(s,this.store.data,this.forwarding) + bytes(candidate) + s.records.length * 2048 > DECISION_LIMITS.bytes) return;
    s.outbox.push(candidate);
    this.store.save();
  }
  manual(channelId: string, messageId?: number): void {
    for (const r of this.records) if (r.channelId === channelId && (messageId === undefined || r.messageId === messageId)) r.pin = 'manual';
    this.store.save();
  }
}

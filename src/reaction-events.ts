/** Incoming reactions are data, never button/command authority. No network or durable outbox. */
export type ReactionType = { type: 'emoji'; emoji: string } | { type: 'custom_emoji'; custom_emoji_id: string } | { type: 'paid' };
export type ReactionActor = { type: 'user'; id: number; is_bot: boolean; name: string } | { type: 'chat'; id: number; name: string } | { type: 'anonymous' };
export interface ReactionEvent {
  updateId: number; messageId: number; date: number;
  chat: { id: number; type: 'private' | 'group' | 'supergroup' | 'channel'; is_forum?: boolean; first_name?: string; title?: string };
  actor: ReactionActor; added: ReactionType[]; removed: ReactionType[];
  counts?: { type: ReactionType; total_count: number }[];
  fromThisBot?: boolean; text?: string;
}
const obj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const positive = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0;
export function reactionText(v: unknown, max = 60): string {
  return typeof v === 'string' ? [...v.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, '').replace(/\s+/gu, ' ').trim()].slice(0, max).join('') : '';
}
function reaction(v: unknown): ReactionType {
  if (!obj(v)) throw new Error('invalid reaction type');
  if (v.type === 'emoji' && typeof v.emoji === 'string' && v.emoji.length > 0 && v.emoji.length <= 32 && !/[\p{Cc}\p{Cs}]/u.test(v.emoji)) return { type: 'emoji', emoji: v.emoji };
  if (v.type === 'custom_emoji' && typeof v.custom_emoji_id === 'string' && /^[1-9]\d{0,63}$/.test(v.custom_emoji_id)) return { type: 'custom_emoji', custom_emoji_id: v.custom_emoji_id };
  if (v.type === 'paid') return { type: 'paid' };
  throw new Error('invalid reaction type');
}
const key = (v: ReactionType) => JSON.stringify(v);
function list(v: unknown): ReactionType[] {
  if (!Array.isArray(v) || v.length > 20) throw new Error('invalid reaction list');
  const result = v.map(reaction);
  if (new Set(result.map(key)).size !== result.length) throw new Error('duplicate reaction');
  return result;
}
export function parseReaction(update: unknown): ReactionEvent {
  if (!obj(update) || !Number.isSafeInteger(update.update_id) || update.update_id < 0) throw new Error('invalid update');
  const count = 'message_reaction_count' in update;
  const field = count ? 'message_reaction_count' : 'message_reaction';
  if (Object.keys(update).some(k => k !== 'update_id' && k !== field)) throw new Error('mixed reaction update');
  const v = update[field];
  if (!obj(v) || !obj(v.chat) || !Number.isSafeInteger(v.chat.id) || v.chat.id === 0 || !['private', 'group', 'supergroup', 'channel'].includes(v.chat.type)
    || (v.chat.type === 'private') !== (v.chat.id > 0) || v.chat.is_forum !== undefined && typeof v.chat.is_forum !== 'boolean'
    || !positive(v.message_id) || !positive(v.date) || !Number.isFinite(new Date(v.date * 1000).getTime())) throw new Error('invalid reaction envelope');
  const chat = { id: v.chat.id, type: v.chat.type, ...(v.chat.is_forum !== undefined ? { is_forum: v.chat.is_forum } : {}), first_name: reactionText(v.chat.first_name), title: reactionText(v.chat.title) };
  if (count) {
    if (v.user !== undefined || v.actor_chat !== undefined || !Array.isArray(v.reactions) || v.reactions.length > 20) throw new Error('invalid reaction counts');
    const counts = v.reactions.map((c: unknown) => {
      if (!obj(c) || !Number.isSafeInteger(c.total_count) || c.total_count < 0) throw new Error('invalid reaction count');
      return { type: reaction(c.type), total_count: c.total_count };
    });
    if (new Set(counts.map((c: {type: ReactionType}) => key(c.type))).size !== counts.length) throw new Error('duplicate count');
    return { updateId: update.update_id, messageId: v.message_id, date: v.date, chat, actor: { type: 'anonymous' }, added: [], removed: [], counts };
  }
  let actor: ReactionActor;
  if (obj(v.user) && v.actor_chat === undefined && positive(v.user.id) && typeof v.user.is_bot === 'boolean') {
    actor = { type: 'user', id: v.user.id, is_bot: v.user.is_bot, name: reactionText(v.user.first_name ?? v.user.username) || `user ${v.user.id}` };
  } else if (v.user === undefined && obj(v.actor_chat) && Number.isSafeInteger(v.actor_chat.id) && v.actor_chat.id < 0 && ['group', 'supergroup', 'channel'].includes(v.actor_chat.type)) {
    actor = { type: 'chat', id: v.actor_chat.id, name: reactionText(v.actor_chat.title ?? v.actor_chat.username) || `chat ${v.actor_chat.id}` };
  } else throw new Error('invalid reaction actor');
  const old = list(v.old_reaction), next = list(v.new_reaction);
  return { updateId: update.update_id, messageId: v.message_id, date: v.date, chat, actor, added: next.filter(r => !old.some(o => key(o) === key(r))), removed: old.filter(r => !next.some(n => key(n) === key(r))) };
}
function label(r: ReactionType): string { return r.type === 'emoji' ? r.emoji : r.type === 'paid' ? 'paid' : `custom emoji ${r.custom_emoji_id}`; }
export function describeReaction(e: ReactionEvent, own: boolean, excerpt?: string): string {
  const target = own && excerpt ? `your message «${reactionText(excerpt)}»` : `message ${e.messageId}`;
  if (e.counts) return `Anonymous reaction count snapshot for ${target}: ${e.counts.map(c => `${label(c.type)}: ${c.total_count}`).join(', ') || 'none'}.`;
  const who = e.actor.type === 'anonymous' ? 'Anonymous' : `${e.actor.type === 'chat' ? 'Chat ' : e.actor.is_bot ? 'Bot ' : ''}${JSON.stringify(e.actor.name)}`;
  return `${who} ${[...(e.added.length ? [`reacted ${e.added.map(label).join(', ')}`] : []), ...(e.removed.length ? [`removed ${e.removed.map(label).join(', ')}`] : [])].join('; ')} to ${target}.`;
}
export const REACTION_WINDOW_MS = 250, REACTION_MAX_AGE_MS = 5 * 60_000;
export interface ReactionBatch { channelId: string; events: ReactionEvent[]; at: number; }
/** Fixed windows: actor 5, chat 20, global 100 / 10s; no flood-driven eviction. */
export class ReactionNotes {
  private batches = new Map<string, ReactionBatch>();
  private actors = new Map<string, number>();
  private chats = new Map<number, number>();
  private total = 0; private window = 0;
  constructor(readonly now: () => number = Date.now) {}
  has(updateId: number): boolean { return [...this.batches.values()].some(b => b.events.some(e => e.updateId === updateId)); }
  add(channelId: string, e: ReactionEvent): string | undefined {
    const now = this.now();
    if (now - this.window >= 10_000) { this.window = now; this.total = 0; this.actors.clear(); this.chats.clear(); }
    const actor = e.actor.type === 'anonymous' ? `anonymous:${e.chat.id}` : `${e.actor.type}:${e.actor.id}`;
    if (this.total >= 100 || (this.actors.get(actor) ?? 0) >= 5 || (this.chats.get(e.chat.id) ?? 0) >= 20) return 'rate limited';
    const batch = this.batches.get(channelId);
    if ((!batch && this.batches.size >= 64) || (batch?.events.length ?? 0) >= 8 || [...this.batches.values()].reduce((n,b) => n+b.events.length,0) >= 128) return 'capacity';
    this.total++; this.actors.set(actor, (this.actors.get(actor) ?? 0) + 1); this.chats.set(e.chat.id, (this.chats.get(e.chat.id) ?? 0) + 1);
    if (batch) batch.events.push(e); else this.batches.set(channelId, { channelId, events: [e], at: now });
    return;
  }
  isCurrent(batch: ReactionBatch): boolean { return this.batches.get(batch.channelId) === batch; }
  all(): ReactionBatch[] { return [...this.batches.values()]; }
  take(id: string): ReactionBatch | undefined { const b = this.batches.get(id); this.batches.delete(id); return b; }
  clear(id?: string): void { if (id) this.batches.delete(id); else this.batches.clear(); }
}

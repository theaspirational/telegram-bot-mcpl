import type { BotMessagesConfig } from './config.js';

export type BotDropReason = 'not-enabled' | 'not-allowlisted' | 'no-mention-or-reply' | 'rate-limited' | 'hourly-cap' | 'depth-limit' | 'malformed' | 'topic-service' | 'owner-command' | 'indirect-sender' | 'unlisted-capacity';
export const MESSAGE_SERVICE_FIELDS = [
  'direct_message_price_changed', 'checklist_tasks_done', 'checklist_tasks_added', 'suggested_post_info', 'suggested_post_approved',
  'suggested_post_approval_failed', 'suggested_post_declined', 'suggested_post_paid', 'suggested_post_refunded', 'chat_owner_left',
  'chat_owner_changed', 'new_chat_members', 'community_chat_joined', 'left_chat_member', 'new_chat_title',
  'new_chat_photo', 'delete_chat_photo', 'group_chat_created', 'supergroup_chat_created', 'channel_chat_created',
  'managed_bot_created', 'poll_option_added', 'poll_option_deleted', 'message_auto_delete_timer_changed', 'migrate_to_chat_id',
  'migrate_from_chat_id', 'pinned_message', 'invoice', 'successful_payment', 'refunded_payment',
  'users_shared', 'chat_shared', 'connected_website', 'write_access_allowed', 'passport_data',
  'proximity_alert_triggered', 'boost_added', 'chat_background_set', 'forum_topic_created', 'forum_topic_edited',
  'forum_topic_closed', 'forum_topic_reopened', 'general_forum_topic_hidden', 'general_forum_topic_unhidden', 'giveaway_created',
  'giveaway', 'giveaway_winners', 'giveaway_completed', 'gift', 'unique_gift',
  'gift_upgrade_sent', 'paid_message_price_changed', 'video_chat_scheduled', 'video_chat_started', 'video_chat_ended',
  'video_chat_participants_invited', 'web_app_data'
] as const;

type ObjectValue = Record<string, any>;
function record(value: unknown): value is ObjectValue { return !!value && typeof value === 'object' && !Array.isArray(value); }
export function positiveId(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value > 0; }

/** Telegram channel identity is not a user identity. Never accept linked forwards here. */
export function channelSender(value: unknown): boolean {
  if (!record(value) || !record(value.chat)) return false;
  return value.chat.type === 'channel' && Number.isSafeInteger(value.chat.id) && value.chat.id < 0
    && value.message_thread_id === undefined && !value.is_automatic_forward
    && (value.sender_chat === undefined || record(value.sender_chat) && value.sender_chat.id === value.chat.id && value.sender_chat.type === 'channel');
}
function envelope(m: ObjectValue): boolean {
  if (!record(m.chat) || !Number.isSafeInteger(m.chat.id) || m.chat.id === 0 || !['private', 'group', 'supergroup', 'channel'].includes(m.chat.type) || !positiveId(m.message_id) || !positiveId(m.date) || !Number.isFinite(new Date(m.date * 1000).getTime())) return false;
  if (m.message_thread_id !== undefined && !positiveId(m.message_thread_id)) return false;
  // Validate all entity ranges before considering a reply; malformed input never bypasses via reply.
  for (const [text, entities] of [[m.text, m.entities], [m.caption, m.caption_entities]]) {
    if (text !== undefined && typeof text !== 'string') return false;
    if (entities !== undefined && (!Array.isArray(entities) || entities.length > 100 || entities.some((e: unknown) => !record(e) || typeof text !== 'string' || !Number.isSafeInteger(e.offset) || !Number.isSafeInteger(e.length) || e.offset < 0 || e.length < 1 || e.offset > text.length - e.length))) return false;
  }
  return true;
}
export function channelAdmission(value: unknown, enabled: boolean): BotDropReason | undefined {
  if (!enabled) return 'not-allowlisted';
  if (!record(value) || !envelope(value) || !channelSender(value) || value.from !== undefined || value.edit_date !== undefined || MESSAGE_SERVICE_FIELDS.some(key => value[key] !== undefined)) return 'malformed';
  if (['via_bot', 'forward_origin', 'forward_date', 'forward_from', 'forward_from_chat'].some(key => value[key] !== undefined)) return 'indirect-sender';
  if (/^\/(?:bots|topics|groups|managedbot)(?:@[A-Za-z0-9_]+)?(?:\s|$)/i.test(value.text ?? '')) return 'owner-command';
}

/** Stateless admission, also used for every album member. Never coerces sender IDs. */
export function botAdmission(value: unknown, config: BotMessagesConfig | undefined, ownId: number | null, username: string | undefined, allowUnlisted = false, ownerId?: number): BotDropReason | undefined {
  if (!config) return 'not-enabled';
  if (!record(value) || !positiveId(ownId)) return 'malformed';
  const m = value;
  if (!envelope(m) || !record(m.from) || m.from.is_bot !== true || !positiveId(m.from.id)) return 'malformed';
  if (['forum_topic_created', 'forum_topic_edited', 'forum_topic_closed', 'forum_topic_reopened', 'general_forum_topic_hidden', 'general_forum_topic_unhidden'].some((key) => m[key])) return 'topic-service';
  if (/^\/(?:bots|topics|groups|managedbot)(?:@[A-Za-z0-9_]+)?(?:\s|$)/i.test(m.text ?? '')) return 'owner-command';
  const unlisted = !config.allowedIds.has(m.from.id);
  if (m.from.id === ownId || m.from.id === ownerId || unlisted && !allowUnlisted) return 'not-allowlisted';
  if (unlisted) {
    if (!['group', 'supergroup', 'channel'].includes(m.chat.type)) return 'not-allowlisted';
    if (m.chat.id >= 0) return 'malformed';
    if (['via_bot', 'forward_origin', 'forward_date', 'forward_from', 'forward_from_chat', 'is_automatic_forward'].some((key) => m[key] !== undefined)) return 'indirect-sender';
  }
  if (m.edit_date !== undefined || MESSAGE_SERVICE_FIELDS.some(key => m[key] !== undefined)) return 'malformed';
  if (m.sender_chat !== undefined && !channelSender(m) || m.is_automatic_forward) return 'indirect-sender';
  // Count consecutive bot-authored ancestors only as actually present, with bounded traversal.
  let target = m.reply_to_message;
  let depth = 0;
  while (record(target) && record(target.from) && target.from.is_bot === true) {
    if (!positiveId(target.from.id)) return 'malformed';
    if (++depth > config.maxReplyDepth) return 'depth-limit';
    target = target.reply_to_message;
  }
  // Groups/channels follow ordinary human delivery, not author-specific addressing.
  if (m.chat.type !== 'private') return;
  const reply = m.reply_to_message;
  if (positiveId(ownId) && record(reply) && !reply.sender_chat && reply.date !== 0 && record(reply.from) && positiveId(reply.from.id) && reply.from.id === ownId) return;
  for (const [text, entities] of [[m.text, m.entities], [m.caption, m.caption_entities]]) {
    if (typeof text !== 'string' || !Array.isArray(entities)) continue;
    for (const e of entities) {
      // Telegram offsets/lengths are UTF-16, exactly the units of String.slice.
      if (entities.some((other) => ['code', 'pre', 'blockquote', 'expandable_blockquote'].includes(other.type) && other.offset < e.offset + e.length && e.offset < other.offset + other.length)) continue;
      if (e.type === 'text_mention' && positiveId(ownId) && positiveId(e.user?.id) && e.user.id === ownId) return;
      if (typeof username !== 'string' || !/^[A-Za-z0-9_]{1,32}$/.test(username)) continue;
      const slice = text.slice(e.offset, e.offset + e.length);
      if (e.type === 'mention' && slice.toLowerCase() === `@${username.toLowerCase()}`) return;
      if (!unlisted && e.type === 'bot_command' && /^\/[A-Za-z0-9_]+@[A-Za-z0-9_]+$/.test(slice) && slice.slice(slice.indexOf('@') + 1).toLowerCase() === username.toLowerCase()) return;
    }
  }
  return 'no-mention-or-reply';
}

/** Listed budgets stay independent; unlisted bots and anonymous channels each have their own fixed 64-entry pool. */
export class BotGuard {
  private budgets = new Map<number, { last: number; window: number; count: number }>();
  private unlistedBudgets = new Map<number, { last: number; window: number; count: number }>();
  private channelBudgets = new Map<number, { last: number; window: number; count: number }>();
  constructor(private config: BotMessagesConfig | undefined, private now: () => number = Date.now) {}
  forget(id: number): void { this.budgets.delete(id); this.unlistedBudgets.delete(id); }
  take(id: number, allowUnlisted = false): BotDropReason | undefined {
    const c = this.config;
    if (!c) return 'not-enabled';
    if (!positiveId(id) || !c.allowedIds.has(id) && !allowUnlisted) return 'not-allowlisted';
    const listed = c.allowedIds.has(id);
    const budgets = listed ? this.budgets : this.unlistedBudgets;
    return this.takeBudget(budgets, id, listed);
  }
  takeChannel(id: number): BotDropReason | undefined {
    if (!Number.isSafeInteger(id) || id >= 0) return 'malformed';
    return this.takeBudget(this.channelBudgets, id, false);
  }
  private takeBudget(budgets: Map<number, { last: number; window: number; count: number }>, id: number, listed: boolean): BotDropReason | undefined {
    const c = this.config;
    if (!c) return 'not-enabled';
    const now = this.now();
    if (!Number.isFinite(now)) return 'malformed';
    // Expire idle entries only after BOTH budgets expire. No flood-driven early eviction.
    for (const table of [budgets, this.unlistedBudgets, this.channelBudgets]) for (const [key, b] of table) if (now - b.last >= c.minIntervalMs && now - b.window >= 3600000) table.delete(key);
    const b = budgets.get(id);
    if (!listed && !b && budgets.size >= 64) return 'unlisted-capacity';
    if (b && now - b.last < c.minIntervalMs) return 'rate-limited';
    if (b && now - b.window < 3600000 && b.count >= c.hourlyCap) return 'hourly-cap';
    budgets.set(id, { last: now, window: b?.window ?? now, count: (b?.count ?? 0) + 1 });
  }
}

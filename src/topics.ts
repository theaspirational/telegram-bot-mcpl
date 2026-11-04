import type { ChatMember, ForumTopic } from 'grammy/types';
import type { Channel } from './state.js';
import { Telegram } from './telegram.js';

export type TopicOperation = 'create' | 'edit' | 'close' | 'reopen' | 'delete' | 'hide' | 'unhide' | 'unpin';
export const TOPIC_ICON_COLORS = [7322096, 16766590, 13338331, 9367192, 16749490, 16478047] as const;
export interface TopicOptions { name?: string; icon_color?: typeof TOPIC_ICON_COLORS[number]; icon_custom_emoji_id?: string; }
export const TOPIC_STRATEGIES = {
  private: { create: true, edit: true, close: false, reopen: false, delete: true, hide: false, unhide: false, unpin: true, general: false },
  forum: { create: true, edit: true, close: true, reopen: true, delete: true, hide: true, unhide: true, unpin: true, general: true },
} as const;
export function topicName(value: unknown): string {
  if (typeof value !== 'string' || !value.length || [...value].length > 128) throw new Error('topic name must contain 1–128 characters');
  return value;
}
export function topicRequestId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new Error('requestId must contain 1–128 letters, digits, underscores or hyphens');
  return value;
}
export function topicOptions(input: Record<string, unknown>, create: boolean): TopicOptions {
  const result: TopicOptions = {};
  if (create) result.name = topicName(input.name);
  else if (input.name !== undefined) result.name = input.name === '' ? '' : topicName(input.name);
  if (input.icon_color !== undefined) {
    if (!create || !Number.isSafeInteger(input.icon_color) || !TOPIC_ICON_COLORS.includes(Number(input.icon_color) as typeof TOPIC_ICON_COLORS[number])) throw new Error('icon_color must be a Telegram-supported topic color');
    result.icon_color = Number(input.icon_color) as typeof TOPIC_ICON_COLORS[number];
  }
  if (input.icon_custom_emoji_id !== undefined) {
    if (typeof input.icon_custom_emoji_id !== 'string' || input.icon_custom_emoji_id.length > 128 || create && !input.icon_custom_emoji_id) throw new Error('icon_custom_emoji_id must be a string identifier (edit permits empty to remove)');
    result.icon_custom_emoji_id = input.icon_custom_emoji_id;
  }
  return result;
}
function memberPresent(member: ChatMember): boolean {
  return ['creator', 'administrator', 'member'].includes(member.status) || member.status === 'restricted' && member.is_member;
}

function requirePinMessages(member: ChatMember, refusal = 'bot needs can_pin_messages to pin or unpin messages'): void {
  if (!(member.status === 'creator' || member.status === 'administrator' && member.can_pin_messages === true)) throw new Error(refusal);
}

/** Shared API core; private chats deliberately lack unsupported close/reopen/General operations. */
export class Topics {
  constructor(private telegram: Telegram, private botId: () => number) {}
  async inspectMessagePin(c: Channel, check: () => void): Promise<void> {
    check();
    if (c.kind === 'private') return;
    const member = await this.telegram.call(() => this.telegram.api.raw.getChatMember({ chat_id: c.chatId, user_id: this.botId() })); check();
    if (member.user.id !== this.botId() || !member.user.is_bot) throw new Error('cannot verify bot can_pin_messages in the target chat');
    requirePinMessages(member);
  }
  async inspect(c: Channel, op: TopicOperation, check: () => void): Promise<typeof TOPIC_STRATEGIES.private | typeof TOPIC_STRATEGIES.forum> {
    const strategy = c.kind === 'private' ? TOPIC_STRATEGIES.private : c.kind === 'supergroup' ? TOPIC_STRATEGIES.forum : undefined;
    if (!strategy || !strategy[op]) throw new Error('topic operation is unsupported for this chat type (private close/reopen are unavailable)');
    if (op !== 'create' && c.threadId === 0 && (!strategy.general || op === 'delete')) throw new Error('unthreaded private main and General deletion are not supported topic targets');
    if ((op === 'hide' || op === 'unhide') && c.threadId !== 0) throw new Error('hide/unhide target must be the forum General channel (topic 0)');
    check();
    if (c.kind === 'private') {
      const me = await this.telegram.call(() => this.telegram.api.raw.getMe()); check();
      if (me.id !== this.botId() || !me.is_bot || !me.has_topics_enabled) throw new Error('bot forum topic mode is not enabled in private chats');
      return strategy;
    }
    const chat = await this.telegram.call(() => this.telegram.api.raw.getChat({ chat_id: c.chatId })); check();
    if (chat.id !== c.chatId || chat.type !== 'supergroup' || !chat.is_forum) throw new Error('target chat is not a forum supergroup');
    const member = await this.telegram.call(() => this.telegram.api.raw.getChatMember({ chat_id: c.chatId, user_id: this.botId() })); check();
    if (member.user.id !== this.botId() || !member.user.is_bot || !memberPresent(member)) throw new Error('bot is not a member of the target forum');
    const manage = member.status === 'creator' || member.status === 'administrator' && member.can_manage_topics === true;
    const remove = member.status === 'creator' || member.status === 'administrator' && member.can_delete_messages === true;
    if (op === 'unpin') { requirePinMessages(member, 'bot needs can_pin_messages to unpin topic messages'); return strategy; }
    if (op === 'delete' ? !remove : !manage && !(op !== 'create' && c.threadId > 0 && c.createdByBot)) throw new Error(op === 'delete' ? 'bot needs can_delete_messages to delete the topic and all its messages' : 'bot needs can_manage_topics or verified topic creator authority');
    return strategy;
  }
  async run(c: Channel, op: TopicOperation, options: TopicOptions): Promise<ForumTopic | true> {
    const api = this.telegram.api.raw;
    return this.telegram.call<ForumTopic | true>(() => {
      if (op === 'create') return api.createForumTopic({ chat_id: c.chatId, ...options, name: options.name! });
      if (op === 'delete') return api.deleteForumTopic({ chat_id: c.chatId, message_thread_id: c.threadId });
      if (c.threadId === 0) {
        if (op === 'edit') return api.editGeneralForumTopic({ chat_id: c.chatId, name: options.name! });
        if (op === 'close') return api.closeGeneralForumTopic({ chat_id: c.chatId });
        if (op === 'hide') return api.hideGeneralForumTopic({ chat_id: c.chatId });
        if (op === 'unhide') return api.unhideGeneralForumTopic({ chat_id: c.chatId });
        if (op === 'unpin') return api.unpinAllGeneralForumTopicMessages({ chat_id: c.chatId });
        if (op === 'reopen') return api.reopenGeneralForumTopic({ chat_id: c.chatId });
        throw new Error('unsupported General topic operation');
      }
      if (op === 'edit') return api.editForumTopic({ chat_id: c.chatId, message_thread_id: c.threadId, ...options });
      if (op === 'close') return api.closeForumTopic({ chat_id: c.chatId, message_thread_id: c.threadId });
      if (op === 'unpin') return api.unpinAllForumTopicMessages({ chat_id: c.chatId, message_thread_id: c.threadId });
      if (op === 'reopen') return api.reopenForumTopic({ chat_id: c.chatId, message_thread_id: c.threadId });
      throw new Error('unsupported topic operation');
    });
  }
}

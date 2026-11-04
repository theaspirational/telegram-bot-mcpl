import type { InlineKeyboardMarkup, LinkPreviewOptions, MessageEntity, ParseMode } from 'grammy/types';

export const EDIT_PROPERTIES = {
  channelId: { type: 'string' }, messageId: { type: 'integer', minimum: 1 },
  text: { type: 'string', minLength: 1, maxLength: 32768 }, parse_mode: { enum: ['Markdown', 'MarkdownV2', 'HTML'] },
  entities: { type: 'array', maxItems: 100, items: { type: 'object' } },
  link_preview_options: { type: 'object', additionalProperties: false, properties: { is_disabled: { type: 'boolean' }, url: { type: 'string' }, prefer_small_media: { type: 'boolean' }, prefer_large_media: { type: 'boolean' }, show_above_text: { type: 'boolean' } } },
  rich_message: { type: 'object', additionalProperties: false, properties: { markdown: { type: 'string', minLength: 1, maxLength: 32768 }, html: { type: 'string', minLength: 1, maxLength: 32768 }, is_rtl: { type: 'boolean' }, skip_entity_detection: { type: 'boolean' } }, oneOf: [{ required: ['markdown'] }, { required: ['html'] }] },
  reply_markup: { type: 'object', additionalProperties: false, properties: { inline_keyboard: { type: 'array', maxItems: 8, items: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'object' } } }, force_reply: { type: 'boolean' } }, required: ['inline_keyboard'] },
};
type RichEdit = { markdown: string; is_rtl?: boolean; skip_entity_detection?: boolean } | { html: string; is_rtl?: boolean; skip_entity_detection?: boolean };
export interface MessageEdit { text?: string; parse_mode?: ParseMode; entities?: MessageEntity[]; link_preview_options?: LinkPreviewOptions; rich_message?: RichEdit; reply_markup?: InlineKeyboardMarkup; }
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('edit field must be an object');
  return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, allowed: string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw new Error('unsupported edit field');
}
function text(value: unknown, maximum: number, empty = false): string {
  if (typeof value !== 'string' || !empty && !value.length || [...value as string].length > maximum) throw new Error(`edit string must contain ${empty ? '0' : '1'}–${maximum} characters`);
  return value;
}
function flags(value: Record<string, unknown>, fields: string[]): void {
  for (const field of fields) if (value[field] !== undefined && typeof value[field] !== 'boolean') throw new Error('edit flag must be boolean');
}
function url(value: unknown, httpsOnly = false): void {
  const source = text(value, 2048); let parsed: URL;
  try { parsed = new URL(source); } catch { throw new Error('edit URL must be valid'); }
  if (!(httpsOnly ? parsed.protocol === 'https:' : ['https:', 'http:', 'tg:'].includes(parsed.protocol))) throw new Error('unsupported edit URL protocol');
}
const COMMON_ENTITIES = ['mention', 'hashtag', 'cashtag', 'bot_command', 'url', 'email', 'phone_number', 'bold', 'italic', 'underline', 'strikethrough', 'spoiler', 'blockquote', 'expandable_blockquote', 'code'];
function entities(value: unknown, source: string): MessageEntity[] {
  if (!Array.isArray(value) || value.length > 100) throw new Error('entities must be a bounded array (100)');
  for (const item of value) {
    const entity = record(item); const type = entity.type;
    const extra = type === 'pre' ? ['language'] : type === 'text_link' ? ['url'] : type === 'text_mention' ? ['user'] : type === 'custom_emoji' ? ['custom_emoji_id'] : type === 'date_time' ? ['unix_time', 'date_time_format'] : [];
    if (typeof type !== 'string' || !COMMON_ENTITIES.includes(type) && !['pre', 'text_link', 'text_mention', 'custom_emoji', 'date_time'].includes(type)) throw new Error('unsupported message entity type');
    keys(entity, ['type', 'offset', 'length', ...extra]);
    if (!Number.isSafeInteger(entity.offset) || Number(entity.offset) < 0 || !Number.isSafeInteger(entity.length) || Number(entity.length) < 1 || Number(entity.offset) + Number(entity.length) > source.length) throw new Error('entity offset/length must fit text in UTF-16 code units');
    if (type === 'pre' && entity.language !== undefined) text(entity.language, 128, true);
    if (type === 'text_link') url(entity.url);
    if (type === 'custom_emoji') text(entity.custom_emoji_id, 128);
    if (type === 'date_time' && (!Number.isSafeInteger(entity.unix_time) || typeof entity.date_time_format !== 'string' || !/^(?:r|w?[dD]?[tT]?)$/.test(entity.date_time_format))) throw new Error('invalid date_time entity');
    if (type === 'text_mention') {
      const user = record(entity.user);
      keys(user, ['id', 'is_bot', 'first_name', 'last_name', 'username', 'language_code', 'is_premium']);
      if (!Number.isSafeInteger(user.id) || Number(user.id) < 1 || typeof user.is_bot !== 'boolean') throw new Error('invalid entity user');
      text(user.first_name, 128); for (const field of ['last_name', 'username', 'language_code']) if (user[field] !== undefined) text(user[field], 128, true); flags(user, ['is_premium']);
    }
  }
  return value as MessageEntity[];
}
const BUTTON_ACTIONS = ['url', 'callback_data', 'web_app', 'login_url', 'disabled', 'switch_inline_query', 'switch_inline_query_current_chat', 'switch_inline_query_chosen_chat', 'copy_text', 'callback_game', 'pay'];
function markup(value: unknown, kind: string): InlineKeyboardMarkup {
  const result = record(value); keys(result, ['inline_keyboard', 'force_reply']); flags(result, ['force_reply']);
  if (!Array.isArray(result.inline_keyboard) || result.inline_keyboard.length > 8) throw new Error('inline_keyboard must contain at most 8 rows');
  for (const [rowIndex, row] of result.inline_keyboard.entries()) {
    if (!Array.isArray(row) || !row.length || row.length > 8) throw new Error('keyboard row must contain 1–8 buttons');
    for (const [column, input] of row.entries()) {
      const button = record(input); keys(button, ['text', 'icon_custom_emoji_id', 'style', ...BUTTON_ACTIONS]); text(button.text, 100);
      if (button.icon_custom_emoji_id !== undefined) text(button.icon_custom_emoji_id, 128);
      if (button.style !== undefined && !['danger', 'success', 'primary'].includes(String(button.style))) throw new Error('invalid keyboard style');
      const actions = BUTTON_ACTIONS.filter((key) => button[key] !== undefined); if (actions.length !== 1) throw new Error('button must have exactly one action');
      const action = actions[0];
      if (action === 'callback_data') { const data = text(button.callback_data, 64); if (Buffer.byteLength(data) > 64) throw new Error('callback_data must contain 1–64 UTF-8 bytes'); }
      else if (action === 'url') url(button.url);
      else if (action === 'switch_inline_query' || action === 'switch_inline_query_current_chat') text(button[action], 256, true);
      else if (action === 'copy_text') { const copy = record(button.copy_text); keys(copy, ['text']); text(copy.text, 256); }
      else if (action === 'web_app') { if (kind !== 'private') throw new Error('web_app button requires a private chat'); const app = record(button.web_app); keys(app, ['url']); url(app.url, true); }
      else if (action === 'login_url') { const login = record(button.login_url); keys(login, ['url', 'forward_text', 'bot_username', 'request_write_access']); url(login.url, true); for (const field of ['forward_text', 'bot_username']) if (login[field] !== undefined) text(login[field], 256); flags(login, ['request_write_access']); }
      else if (action === 'switch_inline_query_chosen_chat') { const chosen = record(button[action]); const fields = ['allow_user_chats', 'allow_bot_chats', 'allow_group_chats', 'allow_channel_chats']; keys(chosen, ['query', ...fields]); flags(chosen, fields); if (chosen.query !== undefined) text(chosen.query, 256, true); }
      else if (action === 'disabled' || action === 'callback_game') { keys(record(button[action]), []); if (action === 'callback_game' && (rowIndex !== 0 || column !== 0)) throw new Error('game button must be first'); }
      else if (action === 'pay' && (button.pay !== true || rowIndex !== 0 || column !== 0)) throw new Error('Pay button must be true and first; Telegram restricts it to invoices');
    }
  }
  return result as unknown as InlineKeyboardMarkup;
}

/** Validate bounded supported API fields; routing/ownership is supplied separately by the server. */
export function messageEdit(args: Record<string, unknown>, kind: string, token: string): MessageEdit {
  keys(args, ['channelId', 'messageId', ...Object.keys(EDIT_PROPERTIES).filter((key) => key !== 'channelId' && key !== 'messageId')]);
  if ((args.text !== undefined) === (args.rich_message !== undefined)) throw new Error('provide exactly one text or rich_message');
  const result: MessageEdit = {};
  if (args.text !== undefined) {
    result.text = text(args.text, args.parse_mode === undefined ? 4096 : 32768);
    if (args.parse_mode !== undefined && args.entities !== undefined) throw new Error('parse_mode and entities are alternatives');
    if (args.parse_mode !== undefined) { if (!['Markdown', 'MarkdownV2', 'HTML'].includes(String(args.parse_mode))) throw new Error('invalid parse_mode'); result.parse_mode = args.parse_mode as ParseMode; }
    if (args.entities !== undefined) result.entities = entities(args.entities, result.text);
  } else {
    if (args.parse_mode !== undefined || args.entities !== undefined) throw new Error('rich_message cannot mix with plain-text formatting');
    const rich = record(args.rich_message); keys(rich, ['markdown', 'html', 'is_rtl', 'skip_entity_detection']);
    if ((rich.markdown !== undefined) === (rich.html !== undefined)) throw new Error('rich_message requires exactly one markdown or html');
    text(rich.markdown ?? rich.html, 32768); flags(rich, ['is_rtl', 'skip_entity_detection']); result.rich_message = rich as RichEdit;
  }
  if (args.link_preview_options !== undefined) { const preview = record(args.link_preview_options); const fields = ['is_disabled', 'prefer_small_media', 'prefer_large_media', 'show_above_text']; keys(preview, ['url', ...fields]); flags(preview, fields); if (preview.url !== undefined) { text(preview.url, 2048, true); if (preview.url) url(preview.url); } result.link_preview_options = preview as LinkPreviewOptions; }
  if (args.reply_markup !== undefined) result.reply_markup = markup(args.reply_markup, kind);
  const serialized = JSON.stringify(result);
  if (serialized.includes(token) || /api\.telegram\.org\/(?:file\/)?bot|<tg-button/i.test(serialized)) throw new Error('credential URLs and embedded rich buttons are forbidden; supply reply_markup separately');
  if (Buffer.byteLength(serialized) > 256 * 1024) throw new Error('edit payload exceeds the 256 KiB ceiling');
  return result;
}
export function editCallbacks(value: unknown, kind: string): string[] {
  if (value === undefined) return [];
  return markup(value, kind).inline_keyboard.flatMap((row) => row.flatMap((button) => 'callback_data' in button ? [button.callback_data] : []));
}

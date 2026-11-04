import type { ReactionTypeEmoji } from 'grammy/types';

// Ordinary Telegram emoji only; custom/paid reactions need a separate authorization and availability contract.
export const REACTION_EMOJI: ReactionTypeEmoji['emoji'][] = [
  '👍', '👎', '❤', '🔥', '🥰', '👏', '😁', '🤔', '🤯', '😱', '🤬', '😢', '🎉', '🤩', '🤮', '💩', '🙏', '👌', '🕊', '🤡', '🥱', '🥴', '😍', '🐳', '❤‍🔥', '🌚', '🌭', '💯', '🤣', '⚡', '🍌', '🏆', '💔', '🤨', '😐', '🍓', '🍾', '💋', '🖕', '😈', '😴', '😭', '🤓', '👻', '👨‍💻', '👀', '🎃', '🙈', '😇', '😨', '🤝', '✍', '🤗', '🫡', '🎅', '🎄', '☃', '💅', '🤪', '🗿', '🆒', '💘', '🙉', '🦄', '😘', '💊', '🙊', '😎', '👾', '🤷‍♂', '🤷', '🤷‍♀', '😡',
];
const aliases: Record<string, ReactionTypeEmoji['emoji']> = { '❤️': '❤', '❤️‍🔥': '❤‍🔥', '🕊️': '🕊', '⚡️': '⚡', '✍️': '✍', '☃️': '☃', '🤷‍♂️': '🤷‍♂', '🤷‍♀️': '🤷‍♀' };
export const REACTION_INPUT_EMOJI = [...REACTION_EMOJI, ...Object.keys(aliases)];
export function reactionEmoji(value: unknown): ReactionTypeEmoji['emoji'] {
  if (typeof value === 'string') {
    const emoji = aliases[value] ?? value;
    if (REACTION_EMOJI.includes(emoji as ReactionTypeEmoji['emoji'])) return emoji as ReactionTypeEmoji['emoji'];
  }
  throw new Error('unsupported reaction emoji; provide one ordinary Telegram reaction emoji');
}

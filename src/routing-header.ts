// Author-prefix compatibility portions adapted from agent-framework 6c5c31af.
// Copyright (c) 2026 antra-tess; SPDX-License-Identifier: MIT.
// Original permission notice: ../test/fixtures/framework-6c5c31af/LICENSE.
import type { ContentBlock } from '@animalabs/mcpl-core';

/** Reply coordinates, not an authorization assertion. Never interpolate raw display text. */
export function routingHeader(channelId: string, topic: number, ids: number[], actor: { id: number; username?: string } | undefined, chat: string, callback = false): string {
  // Bound display-only values and escape controls, separators and brackets (also malformed Unicode).
  const username = actor?.username ? ` username=@${encodeURIComponent(actor.username.slice(0, 64).replace(/[\uD800-\uDFFF]/gu, '\uFFFD'))}` : '';
  return `[channelId=${channelId} topic=${topic} ${callback ? 'buttonMessageId' : 'id'}=${ids.join(',')}] [Telegram source user=${actor?.id ?? 'unknown'}${username} chat=${chat}]`;
}

// Pinned to agent-framework 6c5c31af, src/author-presentation.ts:beginsWithAuthor.
// Preserve its exact colon + (space | LF | end) grammar, including bracketed names.
export function beginsWithAuthor(author: string, text: string): boolean {
  if (!text.startsWith(author) || text.charAt(author.length) !== ':') return false;
  const after = text.charAt(author.length + 1);
  return after === '' || after === ' ' || after === '\n';
}

// Same commit: src/author-presentation.ts:authorShown -> src/supplied-text.ts:suppliedValue.
// Only the one-line name projection and its notice vocabulary are ported, not the renderer.
// Vocabulary from src/notice-tags.ts; differential tests pin this compatibility boundary.
const FRAMEWORK_NOTICE_TAGS = [
  'turn-interrupted', 'closed channel', 'tuned out', 'refusal-rewind',
  'drafts', 'delivered', 'routing', 'channels',
  'continue', 'prose-routing', 'tool-boundary', 'Gate',
  'self-wake', 'discord-send-failed', 'send-undeliverable', 'inference-failed',
  'speech-not-posted', 'reasoning', 'workspace', 'workspace event',
  'conflicts with disk', 'Tune-out', 'Tune-out wake', 'Tune-out cadence',
  'Tune-out cancelled', 'Focus', 'Agent lifecycle', 'Standing dispositions',
  'Channel invitation', 'system', 'toolsets', 'heartbeat',
  'silent heartbeat', 'heartbeat tick', 'Continue', 'current time',
  'reminder', 'Attachment', 'Empty message', 'Image not shown',
  'Audio not shown', 'Content not shown', 'Resource not shown', 'Reference not shown',
  'Text not shown', 'reference', 'ref', 'resource link',
  'withheld', 'unserializable connector value', 'a value that cannot be printed', 'failure could not be described',
  'script', 'truncated', 'cut to fit', 'block not shown',
  'content omitted', 'image not shown', 'Operator note', 'Recall',
  'tool call omitted', 'tool result moved', 'Topic Transition', 'Audio',
  'continuing', 'Document', 'duplicate tool_result for', 'Image',
  'orphan tool_result for', 'Start', 'Tool Result', 'Video',
] as const;
const INVISIBLE = '\\p{Cf}\\p{Default_Ignorable_Code_Point}';
const SKIPPED = `[\\s\\p{Cc}${INVISIBLE}]`;
const tagWord = (word: string): string =>
  [...word].map((c) => (/[\\^$.*+?()[\]{}|/]/.test(c) ? `\\${c}` : c)).join(`${SKIPPED}*`);
const NOTICE_OPENING = new RegExp(
  `\\[(?=${SKIPPED}*(?:${FRAMEWORK_NOTICE_TAGS.map((tag) => tag.split(' ').map(tagWord).join(`${SKIPPED}+`)).join('|')})(?![\\p{L}\\p{N}]))`,
  'giu',
);

export function shownAuthor(name: string): string {
  const line = name.replace(/\r\n|[\r\n\u000b\u000c\u0085\u2028\u2029]/g, '\n').replace(/\n+/g, ' ');
  return line.replace(NOTICE_OPENING, (opening, at: number) => line[at - 1] === '\\' ? opening : `\\${opening}`);
}

/** Keep an existing author line recognizable to the framework's presentAuthor rule. */
export function withRoutingHeader(content: ContentBlock[], header: string, name: string): ContentBlock[] {
  const index = content.findIndex(b => b.type === 'text');
  if (index !== 0) return [{ type: 'text', text: header }, ...content];
  const block = content[index] as Extract<ContentBlock, { type: 'text' }>;
  const shown = shownAuthor(name);
  const named = [name, shown].find(author => beginsWithAuthor(author, block.text));
  // Consume the colon and at most its single recognized separator, never body whitespace.
  const tail = named === undefined ? block.text : block.text.slice(named.length + 1);
  const body = named === undefined ? tail : tail.replace(/^[ \n]/, '');
  const prefix = named === undefined ? '' : `${shown}: `;
  // Only an exact header for this envelope is idempotent; a different claimed address is body text.
  const headed = body === header || body.startsWith(`${header}\n`);
  const text = `${prefix}${headed ? body : header + (body ? `\n${body}` : '')}`;
  if (text === block.text) return content;
  const result = [...content];
  result[index] = { ...block, text };
  return result;
}

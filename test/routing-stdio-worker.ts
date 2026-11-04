// Only Telegram is fake; receive, drain and child stdio are production code.
import { Api } from 'grammy';
import { McplConnection } from '@animalabs/mcpl-core';
import { readConfig } from '../src/config.js';
import { TelegramMcplServer } from '../src/server.js';
import { Store } from '../src/state.js';
import { Telegram } from '../src/telegram.js';
import type { Update } from 'grammy/types';
// Anonymous channel posts require any-admission, independently of the legacy wake alias.
const config = readConfig({ TELEGRAM_BOT_TOKEN: '100:ABCDEFGHIJKLMNOPQRSTUV_fake', TELEGRAM_ALLOWED_CHAT_IDS: '1000,-1000,-2000', TELEGRAM_STATE_FILE: process.argv[2], TELEGRAM_BOT_ADMISSION: 'any', TELEGRAM_ROUTING_HEADER: process.argv[3], TELEGRAM_BOT_WAKE: process.env.TELEGRAM_TEST_WAKE_MODE, TELEGRAM_TRANSCRIBE_COMMAND_JSON: JSON.stringify([process.execPath, '-e', 'process.stdout.write("voice transcript")']) });
config.albumQuietMs = 0;
const api = new Api(config.token);
let sent = 900;
api.config.use(async (_previous, method, payload) => {
  if (method === 'getMe') return { ok: true, result: { id: 100, is_bot: true, username: 'TestBot', first_name: 'Test', has_topics_enabled: true } } as never;
  if (method === 'getFile') return { ok: true, result: { file_id: 'file', file_unique_id: 'unique', file_path: 'photos/file.jpg', file_size: 11 } } as never;
  if (method === 'editMessageReplyMarkup') return { ok: true, result: true } as never;
  if (method === 'answerCallbackQuery') return { ok: true, result: true } as never;
  if (method === 'sendRichMessage') {
    const args = payload as any;
    return { ok: true, result: { message_id: ++sent, date: 1700000000, chat: { id: args.chat_id, type: 'private' }, from: { id: 100, is_bot: true, first_name: 'Test' }, message_thread_id: args.message_thread_id, rich_message: args.rich_message, reply_markup: args.reply_markup } } as never;
  }
  throw new Error(`unexpected fake API method: ${method}`);
});
const bytes = new Uint8Array([255,216,255,224,0,4,1,2,3,255,217]);
const server = new TelegramMcplServer(config, new Store(config.stateFile), new Telegram(config, api, async () => new Response(bytes)), () => {});
// Drive the same production drain explicitly, with no racing background scheduler.
(server as any).schedule = () => {};
const connection = McplConnection.fromStreams(process.stdin, process.stdout);
connection.on('error', () => connection.close());
process.on('message', async (input: { updates: Update[] }) => {
  try { await server.receive(input.updates); await (server as any).drain(); process.send!({ done: true }); }
  catch (e) { process.send!({ error: String(e) }); }
});
await server.serve(connection, false);
if (process.connected) process.disconnect();

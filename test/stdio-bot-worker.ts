// Mock Telegram only; production connector and MCPL serialization over child stdio.
import { Api } from 'grammy';
import { McplConnection } from '@animalabs/mcpl-core';
import { readConfig } from '../src/config.js';
import { TelegramMcplServer } from '../src/server.js';
import { Store } from '../src/state.js';
import { Telegram } from '../src/telegram.js';
import type { Update } from 'grammy/types';

const config = readConfig({ TELEGRAM_ROUTING_HEADER: 'off', TELEGRAM_BOT_TOKEN: '100:ABCDEFGHIJKLMNOPQRSTUV_fake', TELEGRAM_ALLOWED_CHAT_IDS: '-1000', TELEGRAM_STATE_FILE: process.argv[2] });
const api = new Api(config.token);
api.config.use(async (_previous, method) => {
  if (method !== 'getMe') throw new Error('unexpected mock Telegram call');
  return { ok: true, result: { id: 100, is_bot: true, username: 'TestBot', first_name: 'Test' } } as never;
});
const store = new Store(config.stateFile);
const server = new TelegramMcplServer(config, store, new Telegram(config, api, async () => { throw new Error('network forbidden'); }), () => {}, undefined, () => 100000);
const connection = McplConnection.fromStreams(process.stdin, process.stdout);
connection.on('error', () => connection.close());
process.on('message', async (input: { updates: Update[] }) => {
  await server.receive(input.updates);
  await (server as any).drain();
  process.send!({ done: true });
});
await server.serve(connection, false);
if (process.connected) process.disconnect();

#!/usr/bin/env node
import { McplConnection } from '@animalabs/mcpl-core';
import { readConfig } from './config.js';
import { TelegramMcplServer } from './server.js';
import { Store } from './state.js';

let failed = 'startup failed';
async function main(): Promise<void> {
  const config = readConfig();
  const store = new Store(config.stateFile);
  let server: TelegramMcplServer;
  try { server = new TelegramMcplServer(config, store); }
  catch (e) { store.close(); throw e; }
  const connection = McplConnection.fromStreams(process.stdin, process.stdout);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => connection.close());
  connection.on('error', () => connection.close());
  failed = 'stopped on an error';
  await server.serve(connection);
}
main().catch((e) => {
  const reason = (e instanceof Error ? e.message : 'unknown error').replace(/\s+/g, ' ').replace(/\d+:[\w-]{20,}/g, '[redacted]').slice(0, 500);
  console.error(`[telegram-mcpl] ${failed}: ${reason}`);
  process.exitCode = 1;
});

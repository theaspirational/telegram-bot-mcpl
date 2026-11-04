#!/usr/bin/env node
import { McplConnection } from '@animalabs/mcpl-core';
import { readConfig } from './config.js';
import { TelegramMcplServer } from './server.js';
import { Store } from './state.js';

async function main(): Promise<void> {
  const config = readConfig();
  const store = new Store(config.stateFile);
  let server: TelegramMcplServer;
  try { server = new TelegramMcplServer(config, store); }
  catch (e) { store.close(); throw e; }
  const connection = McplConnection.fromStreams(process.stdin, process.stdout);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => connection.close());
  connection.on('error', () => connection.close());
  await server.serve(connection);
}
main().catch(() => { console.error('[telegram-mcpl] startup failed; check config, private token file and state ownership'); process.exitCode = 1; });

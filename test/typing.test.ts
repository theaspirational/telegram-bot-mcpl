import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Typing } from '../src/typing.js';
import { TelegramFailure } from '../src/telegram.js';

import { Clock, settle } from './clock.js';

function setup(send?: (signal: AbortSignal) => Promise<unknown>) {
  const clock = new Clock(); const calls: Array<{ id: string; at: number; signal: AbortSignal }> = []; const errors: unknown[] = [];
  const denied = new Set<string>();
  const typing = new Typing((id) => { if (denied.has(id)) throw new Error('denied'); return { chatId: Number(id), threadId: 0 }; }, (address, signal) => { calls.push({ id: String(address.chatId), at: clock.time, signal }); return send?.(signal) ?? Promise.resolve(true); }, (error) => errors.push(error), clock);
  return { clock, calls, errors, typing, denied };
}

test('typing immediately bridges 7s Host pulses with 4s Telegram refresh and expires its 12s Host lease', async () => {
  const h = setup(); h.typing.start('1'); await settle();
  await h.clock.advance(7000); h.typing.start('1'); await settle();
  await h.clock.advance(12000);
  assert.deepEqual(h.calls.map((c) => c.at), [0, 4000, 8000, 12000, 16000]);
  await h.clock.advance(30000); assert.equal(h.calls.length, 5); assert.equal(h.clock.jobs.size, 0); h.typing.dispose();
});

test('Host-renewed typing lasts beyond two minutes; missed stop still expires the lease and a fresh start works', async () => {
  const h = setup(); h.typing.start('1'); await settle();
  for (let i = 0; i < 24; i++) { await h.clock.advance(7000); h.typing.start('1'); await settle(); }
  assert.equal(h.calls.at(-1)!.at, 168000);
  await h.clock.advance(12000); assert.equal(h.calls.at(-1)!.at, 176000); assert.equal(h.clock.jobs.size, 0);
  const count = h.calls.length; await h.clock.advance(20000); assert.equal(h.calls.length, count);
  h.typing.start('1'); await settle(); assert.equal(h.calls.at(-1)!.at, 200000);
  h.typing.stop('1'); h.typing.start('1'); await settle(); assert.equal(h.calls.length, count + 2);
  h.typing.dispose(); assert.equal(h.clock.jobs.size, 0);
});

test('typing targets are independent and stop affects only the exact target', async () => {
  const h = setup(); h.typing.start('1'); h.typing.start('2'); await settle();
  h.typing.stop('1'); await h.clock.advance(4000);
  assert.deepEqual(h.calls.map((c) => c.id), ['1', '2', '2']);
  h.denied.add('2'); await h.clock.advance(4000); assert.equal(h.calls.length, 3); assert.equal(h.clock.jobs.size, 0); h.typing.dispose();
});

test('429 cooldown survives stop/new start, never renews the lease, and 403 suppresses an episode', async () => {
  let count = 0; const h = setup(async () => { if (++count === 1) throw new TelegramFailure(429, 30); return true; });
  h.typing.start('1'); await settle(); h.typing.stop('1'); h.typing.start('1'); await settle();
  for (let i = 0; i < 4; i++) { await h.clock.advance(7000); h.typing.start('1'); await settle(); }
  assert.equal(h.calls.length, 1); await h.clock.advance(2000); assert.equal(h.calls.at(-1)!.at, 30000); h.typing.dispose();
  const quiet = setup(async () => { throw new TelegramFailure(429, 30); }); quiet.typing.start('1'); await settle();
  await quiet.clock.advance(40000); assert.equal(quiet.calls.length, 1); assert.equal(quiet.clock.jobs.size, 0); quiet.typing.dispose();
  const forbidden = setup(async () => { throw new TelegramFailure(403); }); forbidden.typing.start('1'); await settle();
  for (let i = 0; i < 4; i++) { await forbidden.clock.advance(7000); forbidden.typing.start('1'); await settle(); }
  assert.equal(forbidden.calls.length, 1); assert.equal(forbidden.errors.length, 1); forbidden.typing.dispose();
});

test('timeout aborts a single flight; ignored abort cannot overlap or resurrect an old generation', async () => {
  let release: (() => void) | undefined;
  const h = setup(() => new Promise<void>((resolve) => { release = resolve; })); h.typing.start('1'); await settle();
  await h.clock.advance(3000); assert.equal(h.calls[0].signal.aborted, true);
  h.typing.stop('1'); h.typing.start('1'); await settle(); await h.clock.advance(4000); assert.equal(h.calls.length, 1);
  release!(); await settle(); assert.equal(h.calls.length, 2, 'new generation waits for the old underlying promise');
  h.typing.dispose(); release!(); await settle(); await h.clock.advance(30000); assert.equal(h.calls.length, 2); assert.equal(h.clock.jobs.size, 0);
});

test('old 403 callback cannot cap a fresh episode and stopAll/dispose abort requests without awaiting them', async () => {
  let reject: ((error: Error) => void) | undefined; let attempt = 0;
  const h = setup(() => ++attempt === 1 ? new Promise<void>((_resolve, r) => { reject = r; }) : Promise.resolve(true));
  h.typing.start('1'); await settle(); h.typing.stop('1'); h.typing.start('1'); await settle();
  reject!(new TelegramFailure(403)); await settle(); await h.clock.advance(4000); assert.equal(h.calls.length, 3); assert.equal(h.errors.length, 0);
  h.typing.stopAll(); await h.clock.advance(20000); assert.equal(h.calls.length, 3); h.typing.dispose(); assert.equal(h.clock.jobs.size, 0);
});

test('a late old-generation 429 gates the replacement request even after ignored abort', async () => {
  let reject: ((error: Error) => void) | undefined; let attempt = 0;
  const h = setup(() => ++attempt === 1 ? new Promise<void>((_resolve, r) => { reject = r; }) : Promise.resolve(true));
  h.typing.start('1'); await settle(); h.typing.stop('1'); h.typing.start('1'); await settle();
  reject!(new TelegramFailure(429, 30)); await settle(); assert.equal(h.calls.length, 1);
  for (let i = 0; i < 4; i++) { await h.clock.advance(7000); h.typing.start('1'); await settle(); }
  assert.equal(h.calls.length, 1); await h.clock.advance(2000); assert.equal(h.calls.length, 2); assert.equal(h.calls[1].at, 30000);
  assert.equal(h.errors.length, 0); h.typing.dispose();
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CredentialDirectory, ManagedBotError, ManagedBots } from '../src/managed-bots.js';
import { Store } from '../src/state.js';

const OWNER = 9;
const root = process.getuid?.() === 0;
const secret = (id: number) => `${id}:SENTINELtokenSECRETvalue_${id}_abcdefghij`;
const ME = { username: 'ManagerBot', can_manage_bots: true };
const ev = (botId: number, username: string | null = `Acme_bot`, creator = OWNER, extra: Record<string, unknown> = {}) => ({ user: { id: creator, is_bot: false, first_name: 'x' }, bot: { id: botId, is_bot: true, first_name: 'b', ...(username ? { username } : {}) }, ...extra });

async function rig(opts: { me?: { username?: string; can_manage_bots?: boolean }; token?: (id: number) => unknown; credentials?: (dir: string) => CredentialDirectory; mode?: number } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'managed-bots-test-'));
  const state = join(base, 'state'); const cred = join(base, 'cred'); mkdirSync(state, { mode: 0o700 }); mkdirSync(cred, { mode: opts.mode ?? 0o700 });
  chmodSync(cred, opts.mode ?? 0o700);
  const file = join(state, 'state.json');
  let store = new Store(file);
  const clock = { t: 1_700_000_000_000 };
  const logs: string[] = []; const fetched: number[] = [];
  const deps = { fetchToken: async (id: number) => { fetched.push(id); const v = opts.token ? opts.token(id) : secret(id); if (v instanceof Error) throw v; return v; }, now: () => clock.t, log: (s: string) => logs.push(s) };
  const make = () => new ManagedBots(store, opts.credentials ? opts.credentials(cred) : new CredentialDirectory(cred), deps, OWNER, 1800_000);
  let bots = make(); await bots.init(opts.me ?? ME);
  const everything = () => [JSON.stringify(store.data), existsSync(file) ? readFileSync(file, 'utf8') : '', logs.join('\n'), JSON.stringify(bots.status())].join('\n');
  return { base, state, cred, file, store, clock, logs, fetched, bots, everything,
    async restart() { store.close(); store = new Store(file); (this as any).store = store; bots = make(); (this as any).bots = bots; await bots.init(opts.me ?? ME); return { store, bots }; },
    done() { store.close(); rmSync(base, { recursive: true, force: true }); } };
}
const credFiles = (r: { cred: string }) => readdirSync(r.cred).sort();

test('availability: disabled management, missing username and unsafe credential directories fail closed with fixed codes', async () => {
  for (const [me, reason] of [[{ username: 'ManagerBot', can_manage_bots: false }, 'bot-management-disabled'], [{ username: 'ManagerBot' }, 'bot-management-disabled'], [{ can_manage_bots: true }, 'manager-username-missing']] as const) {
    const r = await rig({ me });
    try {
      assert.equal(r.bots.available, false); assert.equal(r.bots.unavailableReason, reason);
      assert.match(await r.bots.command('/managedbot new Acme_bot'), /unavailable \(.*\)\. Nothing was created/);
      assert.match(await r.bots.command('/managedbot adopt 5'), /unavailable/);
      assert.equal(await r.bots.event(ev(5)), 'managed-event-unavailable');
      assert.deepEqual(r.fetched, []); assert.equal(r.store.data.managedBots?.bots.length ?? 0, 0);
      assert.equal((r.bots.status() as any).available, false);
    } finally { r.done(); }
  }
  const unsafe = await rig({ mode: 0o750 });
  try { assert.equal(unsafe.bots.unavailableReason, 'credential-dir-unsafe'); } finally { unsafe.done(); }
  const symlinked = await rig();
  try {
    const real = join(symlinked.base, 'real'); mkdirSync(real, { mode: 0o700 }); const link = join(symlinked.base, 'link'); symlinkSync(real, link);
    for (const dir of [link, join(symlinked.base, 'missing'), symlinked.file]) assert.rejects(() => new CredentialDirectory(dir).check(), (e: any) => e instanceof ManagedBotError && e.code === 'credential-dir-unsafe');
    await assert.rejects(() => new CredentialDirectory(symlinked.cred, 12345).check(), (e: any) => e.code === 'credential-dir-unsafe', 'wrong owner');
    assert.throws(() => new CredentialDirectory('relative/dir'), (e: any) => e.code === 'credential-dir-invalid');
    assert.throws(() => new CredentialDirectory('/a/../b'), (e: any) => e.code === 'credential-dir-invalid');
  } finally { symlinked.done(); }
});

test('new: one live request, exact link, strict username and name validation, cancel', async () => {
  const r = await rig();
  try {
    const reply = await r.bots.command('/managedbot new Acme_bot Acme Support');
    assert.match(reply, /https:\/\/t\.me\/newbot\/ManagerBot\/Acme_bot\?name=Acme%20Support\n/);
    assert.ok(!reply.includes('request_id'));
    assert.match(await r.bots.command('/managedbot new Other_bot'), /already live/);
    assert.equal((r.bots.status() as any).intent.username, 'Acme_bot');
    assert.match(await r.bots.command('/managedbot cancel'), /Cancelled the request for @Acme_bot/);
    assert.match(await r.bots.command('/managedbot cancel'), /No live managed-bot request/);
    for (const bad of ['/managedbot new', '/managedbot new acme', '/managedbot new 1bot', '/managedbot new a-bot', '/managedbot new bot', `/managedbot new ${'a'.repeat(30)}bot`, '/managedbot new Acme_bot \u0007bell', `/managedbot new Acme_bot ${'n'.repeat(65)}`, '/managedbot frobnicate', '/managedbot adopt', '/managedbot adopt 0', '/managedbot adopt 1 2', '/managedbot', '/managedbot adopt 1e3']) assert.match(await r.bots.command(bad), /^Usage: /, bad);
    assert.equal(r.store.data.managedBots?.intent, undefined);
    assert.match(await r.bots.command('/managedbot new ACME_BOT'), /t\.me\/newbot\/ManagerBot\/ACME_BOT\n/);
  } finally { r.done(); }
});

test('a matching owner-created event binds once, publishes privately, and no secret reaches state, logs, status or replies', async () => {
  const r = await rig();
  try {
    await r.bots.command('/managedbot new Acme_bot');
    assert.equal(await r.bots.event(ev(777, 'ACME_bot')), 'managed-event-bound-stored');
    assert.deepEqual(r.fetched, [777]);
    assert.deepEqual(credFiles(r), ['777.token']);
    assert.equal(readFileSync(join(r.cred, '777.token'), 'utf8'), secret(777));
    assert.equal(statSync(join(r.cred, '777.token')).mode & 0o777, 0o600);
    const rec = r.store.data.managedBots!.bots[0];
    assert.deepEqual({ ...rec, firstSeenAt: 0 }, { botId: 777, username: 'ACME_bot', creatorId: OWNER, status: 'stored', firstSeenAt: 0, repeatCount: 0, credential: '777.token' });
    assert.equal(r.store.data.managedBots!.intent, undefined, 'intent consumed');
    const text = r.everything() + await r.bots.command('/managedbot status') + await r.bots.command('/managedbot adopt 777');
    assert.ok(!text.includes('SENTINEL') && !text.includes(r.cred) && !text.includes(r.base), 'no token, hash material or filesystem path');
    assert.match(text, /777 @ACME_bot stored ref=777\.token/);
    // The generic receipt ledger carries fixed words only.
    assert.ok(r.store.data.receipts.every((x) => /^managed:/.test(x.id) && /^[a-z0-9-]+$/.test(x.status)));
  } finally { r.done(); }
});

test('creators other than the configured human owner never mint a record or fetch', async () => {
  const r = await rig();
  try {
    await r.bots.command('/managedbot new Acme_bot');
    assert.equal(await r.bots.event(ev(1, 'Acme_bot', 77)), 'managed-event-creator-denied');
    assert.equal(await r.bots.event({ ...ev(2, 'Acme_bot'), user: { id: OWNER, is_bot: true } }), 'managed-event-creator-denied');
    assert.deepEqual(r.fetched, []); assert.equal(r.store.data.managedBots!.bots.length, 0); assert.equal(r.store.data.managedBots!.denied, 2);
    assert.ok(r.store.data.managedBots!.intent, 'a denied event neither consumes nor cancels the live request');
    for (const bad of [null, {}, { user: { id: OWNER, is_bot: false } }, { bot: { id: 5, is_bot: true } }, ev(0), ev(-5), ev(1.5), { ...ev(5), bot: { id: 5, is_bot: false } }, { ...ev(5), user: { id: '9', is_bot: false } }, { ...ev(5), user: { id: OWNER } }, ev(2 ** 60)]) assert.equal(await r.bots.event(bad), 'managed-event-malformed');
    assert.deepEqual(r.fetched, []);
  } finally { r.done(); }
});

test('unsolicited, unmatched and username-less events are quarantined without a fetch; the live request survives', async () => {
  const r = await rig();
  try {
    assert.equal(await r.bots.event(ev(10, 'First_bot')), 'managed-event-quarantined-unsolicited');
    await r.bots.command('/managedbot new Acme_bot');
    assert.equal(await r.bots.event(ev(11, 'Other_bot')), 'managed-event-quarantined-unmatched');
    assert.equal(await r.bots.event(ev(12, null)), 'managed-event-quarantined-unmatched');
    assert.equal(await r.bots.event(ev(13, 'bad-name')), 'managed-event-quarantined-unmatched');
    assert.deepEqual(r.fetched, []); assert.ok(r.store.data.managedBots!.intent);
    assert.deepEqual(r.store.data.managedBots!.bots.map((b) => [b.botId, b.status, b.username]), [[10, 'quarantined-unsolicited', 'First_bot'], [11, 'quarantined-unmatched', 'Other_bot'], [12, 'quarantined-unmatched', ''], [13, 'quarantined-unmatched', '']]);
    assert.deepEqual(credFiles(r), []);
  } finally { r.done(); }
});

test('duplicate, token-change and owner-change events for a known bot are metadata-only: no fetch, no overwrite, no new approval', async () => {
  const r = await rig();
  try {
    await r.bots.command('/managedbot new Acme_bot');
    await r.bots.event(ev(20, 'Acme_bot'));
    const before = readFileSync(join(r.cred, '20.token'), 'utf8');
    r.fetched.length = 0;
    await r.bots.command('/managedbot new Next_bot');
    assert.equal(await r.bots.event(ev(20, 'Acme_bot')), 'managed-event-known-bot');
    assert.equal(await r.bots.event(ev(20, 'Acme_bot', 4242)), 'managed-event-known-bot', 'a different user on a known bot id is still not new approval');
    assert.deepEqual(r.fetched, []);
    assert.equal(readFileSync(join(r.cred, '20.token'), 'utf8'), before);
    assert.equal(r.store.data.managedBots!.bots[0].repeatCount, 2);
    assert.ok(r.store.data.managedBots!.intent, 'a replay never consumes the next live request');
    // The same holds for quarantined, failed and uncertain records.
    await r.bots.event(ev(21, 'Zzz_bot')); r.store.data.managedBots!.bots.push({ botId: 22, username: 'F_bot', creatorId: OWNER, status: 'failed', firstSeenAt: 1, repeatCount: 0, reason: 'token-invalid' });
    for (const id of [21, 22]) assert.equal(await r.bots.event(ev(id, 'Next_bot')), 'managed-event-known-bot');
    assert.deepEqual(r.fetched, []);
  } finally { r.done(); }
});

test('adopt is a narrow recovery for observed, owner-created quarantined records only', async () => {
  const r = await rig();
  try {
    await r.bots.event(ev(30, 'Edited_bot'));
    await r.bots.command('/managedbot new Acme_bot');
    await r.bots.event(ev(31, 'Edited2_bot'));
    r.store.data.managedBots!.bots.push({ botId: 32, username: 'Foreign_bot', creatorId: 77, status: 'quarantined-unsolicited', firstSeenAt: 1, repeatCount: 0 });
    for (const status of ['fetching', 'stored', 'uncertain', 'failed'] as const) r.store.data.managedBots!.bots.push({ botId: 40 + r.store.data.managedBots!.bots.length, username: 'X_bot', creatorId: OWNER, status, firstSeenAt: 1, repeatCount: 0, ...(status === 'stored' ? { credential: `${40 + r.store.data.managedBots!.bots.length}.token` } : {}) });
    const refused = /^Only a quarantined bot that you created and that was already observed can be adopted\. Nothing was fetched\.$/;
    for (const id of ['999', '32', '41', '42', '43', '44']) assert.match(await r.bots.command(`/managedbot adopt ${id}`), refused, id);
    assert.deepEqual(r.fetched, []);
    assert.match(await r.bots.command('/managedbot adopt 31'), /Stored the credential for @Edited2_bot; reference 31\.token/);
    assert.match(await r.bots.command('/managedbot adopt 30'), /reference 30\.token/);
    assert.deepEqual(r.fetched, [31, 30]); assert.deepEqual(credFiles(r), ['30.token', '31.token']);
    assert.ok(r.store.data.managedBots!.intent, 'adoption does not consume an unrelated live request');
    assert.match(await r.bots.command('/managedbot adopt 30'), refused, 'adopting twice is refused');
    assert.deepEqual(r.fetched, [31, 30]);
  } finally { r.done(); }
});

test('expiry, cancellation and restart never reauthorize an old event', async () => {
  const r = await rig();
  try {
    await r.bots.command('/managedbot new Acme_bot');
    const expiresAt = r.store.data.managedBots!.intent!.expiresAt;
    r.clock.t = expiresAt - 1;
    const { bots, store } = await r.restart();
    assert.equal(store.data.managedBots!.intent!.expiresAt, expiresAt, 'restart does not extend the request');
    r.clock.t = expiresAt;
    assert.equal(await bots.event(ev(50, 'Acme_bot')), 'managed-event-quarantined-unsolicited');
    assert.equal((bots.status() as any).intent, null);
    assert.deepEqual(r.fetched, []);
    await bots.command('/managedbot new Acme_bot');
    await bots.command('/managedbot cancel');
    assert.equal(await bots.event(ev(51, 'Acme_bot')), 'managed-event-quarantined-unsolicited');
    assert.deepEqual(r.fetched, []);
    assert.equal(r.store.data.managedBots!.bots.find((b) => b.botId === 50)!.status, 'quarantined-unsolicited');
  } finally { r.done(); }
});

test('the fetch intent is durable before the API call; a restart mid-fetch is uncertain and never refetches', async () => {
  let release!: (v: unknown) => void;
  const r = await rig({ token: () => new Promise((resolve) => { release = resolve; }) as never });
  try {
    await r.bots.command('/managedbot new Acme_bot');
    const pending = r.bots.event(ev(60, 'Acme_bot'));
    await new Promise((x) => setTimeout(x, 20));
    const onDisk = JSON.parse(readFileSync(r.file, 'utf8')).managedBots;
    assert.equal(onDisk.bots[0].status, 'fetching'); assert.equal(onDisk.intent, undefined);
    assert.deepEqual(credFiles(r), []);
    void pending;
    const { bots, store } = await r.restart();
    assert.equal(store.data.managedBots!.bots[0].status, 'uncertain'); assert.equal(store.data.managedBots!.bots[0].reason, 'restart-during-fetch');
    r.fetched.length = 0;
    assert.equal(await bots.event(ev(60, 'Acme_bot')), 'managed-event-known-bot');
    assert.deepEqual(r.fetched, []); assert.deepEqual(credFiles(r), []);
    assert.match(await bots.command('/managedbot adopt 60'), /^Only a quarantined bot/);
    release(secret(60));
  } finally { r.done(); }
});

test('wrong, malformed or failing token results retain a fixed code and leak nothing', async () => {
  const cases: Array<[string, (id: number) => unknown, string]> = [
    ['other-bot prefix', () => secret(999), 'token-invalid'], ['not a token', () => 'SENTINELnotatoken', 'token-invalid'], ['short', (id) => `${id}:abc`, 'token-invalid'],
    ['non-string', () => ({ token: 'SENTINEL' }), 'token-invalid'], ['empty', () => '', 'token-invalid'], ['newline', (id) => `${id}:SENTINELtokenSECRETvalue_abcdefghij\n`, 'token-invalid'],
    ['api failure', () => new Error('POST https://api.telegram.org/botSENTINELtokenSECRET/getManagedBotToken failed: SENTINEL'), 'token-fetch-failed'],
  ];
  for (const [label, token, reason] of cases) {
    const r = await rig({ token });
    try {
      await r.bots.command('/managedbot new Acme_bot');
      assert.equal(await r.bots.event(ev(70, 'Acme_bot')), 'managed-event-bound-failed', label);
      const rec = r.store.data.managedBots!.bots[0];
      assert.equal(rec.status, 'failed', label); assert.equal(rec.reason, reason, label);
      assert.deepEqual(credFiles(r), [], label);
      assert.ok(!r.everything().includes('SENTINEL'), label);
      assert.match(await r.bots.command('/managedbot adopt 70'), /^Only a quarantined bot/, 'failed records are retained for manual reconciliation');
      assert.equal(await r.bots.event(ev(70, 'Acme_bot')), 'managed-event-known-bot');
      assert.equal(r.fetched.length, 1, `${label}: no automatic refetch`);
    } finally { r.done(); }
  }
});

test('publication never overwrites, follows links or leaves temporaries; failures are fixed codes', async () => {
  const existing = await rig();
  try {
    writeFileSync(join(existing.cred, '80.token'), 'previous-credential', { mode: 0o600 });
    await existing.bots.command('/managedbot new Acme_bot');
    assert.equal(await existing.bots.event(ev(80, 'Acme_bot')), 'managed-event-bound-failed');
    assert.equal(existing.store.data.managedBots!.bots[0].reason, 'credential-exists');
    assert.equal(readFileSync(join(existing.cred, '80.token'), 'utf8'), 'previous-credential');
    assert.deepEqual(credFiles(existing), ['80.token']);
    assert.ok(!existing.everything().includes('SENTINEL'));
  } finally { existing.done(); }
  const linked = await rig();
  try {
    const outside = join(linked.base, 'outside.txt'); symlinkSync(outside, join(linked.cred, '81.token'));
    await linked.bots.command('/managedbot new Acme_bot');
    assert.equal(await linked.bots.event(ev(81, 'Acme_bot')), 'managed-event-bound-failed');
    assert.equal(existsSync(outside), false, 'a planted link is never followed');
    assert.deepEqual(credFiles(linked), ['81.token']);
  } finally { linked.done(); }
  const swapped = await rig();
  try {
    await swapped.bots.command('/managedbot new Acme_bot');
    chmodSync(swapped.cred, 0o755);
    assert.equal(await swapped.bots.event(ev(82, 'Acme_bot')), 'managed-event-bound-failed');
    assert.equal(swapped.store.data.managedBots!.bots[0].reason, 'credential-dir-unsafe');
    chmodSync(swapped.cred, 0o700); assert.deepEqual(credFiles(swapped), []);
  } finally { swapped.done(); }
  if (!root) {
    const readonly = await rig();
    try {
      await readonly.bots.command('/managedbot new Acme_bot'); chmodSync(readonly.cred, 0o500);
      assert.equal(await readonly.bots.event(ev(83, 'Acme_bot')), 'managed-event-bound-failed');
      assert.equal(readonly.store.data.managedBots!.bots[0].reason, 'credential-write-failed');
      chmodSync(readonly.cred, 0o700); assert.deepEqual(credFiles(readonly), [], 'no temporary or partial file');
      assert.ok(!readonly.everything().includes('SENTINEL'));
    } finally { chmodSync(readonly.cred, 0o700); readonly.done(); }
  }
  const direct = await rig();
  try {
    const dir = new CredentialDirectory(direct.cred);
    assert.equal(await dir.publish(90, secret(90)), '90.token');
    await assert.rejects(() => dir.publish(90, 'other'), (e: any) => e.code === 'credential-exists' && e.uncertain === false && !String(e.message).includes('other'));
    assert.equal(readFileSync(join(direct.cred, '90.token'), 'utf8'), secret(90));
    assert.deepEqual(credFiles(direct), ['90.token']);
  } finally { direct.done(); }
});

test('an uncertain publication stays uncertain, and unexpected errors never echo their text', async () => {
  class Flaky extends CredentialDirectory { constructor(dir: string, private readonly failure: Error) { super(dir); } async publish(): Promise<string> { throw this.failure; } }
  for (const [failure, status, reason] of [[new ManagedBotError('credential-sync-failed', true), 'uncertain', 'credential-sync-failed'], [new ManagedBotError('credential-verify-failed', true), 'uncertain', 'credential-verify-failed'], [new Error('EIO writing /secret/path SENTINELtoken'), 'uncertain', 'credential-write-failed'], [new ManagedBotError('credential-write-failed'), 'failed', 'credential-write-failed']] as const) {
    const r = await rig({ credentials: (dir) => new Flaky(dir, failure) });
    try {
      await r.bots.command('/managedbot new Acme_bot');
      await r.bots.event(ev(100, 'Acme_bot'));
      const rec = r.store.data.managedBots!.bots[0];
      assert.deepEqual([rec.status, rec.reason, rec.credential], [status, reason, undefined]);
      assert.ok(!r.everything().includes('SENTINEL') && !r.everything().includes('/secret/path'));
    } finally { r.done(); }
  }
});

test('concurrent duplicate events for one bot fetch once', async () => {
  const r = await rig();
  try {
    await r.bots.command('/managedbot new Acme_bot');
    const results = await Promise.all([r.bots.event(ev(110, 'Acme_bot')), r.bots.event(ev(110, 'Acme_bot')), r.bots.event(ev(110, 'Acme_bot'))]);
    assert.deepEqual(results.sort(), ['managed-event-bound-stored', 'managed-event-known-bot', 'managed-event-known-bot']);
    assert.deepEqual(r.fetched, [110]); assert.deepEqual(credFiles(r), ['110.token']);
  } finally { r.done(); }
});

test('the record ceiling is hard: no eviction, no new request, no fetch', async () => {
  const r = await rig();
  try {
    for (let i = 1; i <= 50; i++) await r.bots.event(ev(1000 + i, 'Obs_bot'));
    assert.equal(r.store.data.managedBots!.bots.length, 50);
    assert.match(await r.bots.command('/managedbot new Acme_bot'), /ceiling is reached/);
    assert.equal(await r.bots.event(ev(2000, 'Acme_bot')), 'managed-event-ceiling');
    assert.equal(r.store.data.managedBots!.bots.length, 50); assert.deepEqual(r.fetched, []);
  } finally { r.done(); }
});

test('persisted managed state is validated on load and survives a restart', async () => {
  const r = await rig();
  try {
    await r.bots.command('/managedbot new Acme_bot'); await r.bots.event(ev(120, 'Acme_bot')); await r.bots.command('/managedbot new Next_bot');
    const snapshot = readFileSync(r.file, 'utf8');
    const { store } = await r.restart();
    assert.equal(store.data.managedBots!.bots[0].credential, '120.token'); assert.equal(store.data.managedBots!.intent!.username, 'Next_bot');
    store.close();
    const good = JSON.parse(snapshot);
    const mutate = (fn: (m: any) => void) => { const copy = structuredClone(good); fn(copy.managedBots); writeFileSync(r.file, JSON.stringify(copy)); };
    for (const fn of [
      (m: any) => { delete m.bots[0].credential; }, (m: any) => { m.bots[0].credential = '../120.token'; }, (m: any) => { m.bots[0].credential = '121.token'; },
      (m: any) => { m.bots[0].status = 'bogus'; }, (m: any) => { m.bots.push({ ...m.bots[0] }); }, (m: any) => { m.bots[0].reason = 'Has Spaces'; },
      (m: any) => { m.bots[0].botId = 0; }, (m: any) => { m.intent.username = 'nope'; }, (m: any) => { m.intent.expiresAt = m.intent.createdAt; },
      (m: any) => { m.denied = -1; }, (m: any) => { m.bots = 'x'; }, (m: any) => { m.bots[0].username = 'x'.repeat(40); },
    ]) { mutate(fn); assert.throws(() => new Store(r.file), /corrupt|unsupported/); }
    writeFileSync(r.file, snapshot); new Store(r.file).close();
  } finally { rmSync(r.base, { recursive: true, force: true }); }
});

test('the configured path is walked component by component: links and unsafe ancestors are refused at startup and at publication', async () => {
  const base = mkdtempSync(join(tmpdir(), 'managed-anchor-'));
  try {
    const real = join(base, 'real'); mkdirSync(join(real, 'keys'), { recursive: true, mode: 0o700 }); chmodSync(real, 0o700); chmodSync(join(real, 'keys'), 0o700);
    const alias = join(base, 'alias'); symlinkSync(real, alias);
    const unsafe = (e: any) => e instanceof ManagedBotError && e.code === 'credential-dir-unsafe' && !String(e.message).includes(base);
    // A symlinked ancestor, even above a perfectly private final directory.
    await assert.rejects(() => new CredentialDirectory(join(alias, 'keys')).check(), unsafe);
    await assert.rejects(() => new CredentialDirectory(join(alias, 'keys')).publish(1, secret(1)), unsafe);
    assert.deepEqual(readdirSync(join(real, 'keys')), [], 'nothing is published through the link');
    // The final component being a link is still refused, and the plain path still works.
    const finalLink = join(base, 'finallink'); symlinkSync(join(real, 'keys'), finalLink);
    await assert.rejects(() => new CredentialDirectory(finalLink).check(), unsafe);
    const plain = new CredentialDirectory(join(real, 'keys'));
    await plain.check(); assert.equal(await plain.publish(2, secret(2)), '2.token');
    assert.deepEqual(readdirSync(join(real, 'keys')), ['2.token']);
    // Unsafe ancestors: group/other-writable, and sticky but not root-owned.
    const open777 = join(base, 'open'); mkdirSync(join(open777, 'keys'), { recursive: true, mode: 0o700 }); chmodSync(join(open777, 'keys'), 0o700);
    for (const mode of [0o775, 0o757, 0o777, 0o1777]) { chmodSync(open777, mode); await assert.rejects(() => new CredentialDirectory(join(open777, 'keys')).publish(3, secret(3)), unsafe, mode.toString(8)); }
    chmodSync(open777, 0o700); await new CredentialDirectory(join(open777, 'keys')).check();
    assert.deepEqual(readdirSync(join(open777, 'keys')), []);
    // A wrong-owner ancestor (injected connector uid) is refused as well.
    await assert.rejects(() => new CredentialDirectory(join(real, 'keys'), 4242).check(), unsafe);
    // The conventional root-owned sticky /tmp above a private fixture stays usable (the fixture itself lives in it), but is not itself a credential directory.
    if (statSync(tmpdir()).uid === 0 && (statSync(tmpdir()).mode & 0o1000) !== 0) await assert.rejects(() => new CredentialDirectory(tmpdir()).check(), unsafe);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('replacing an ancestor with a link after the startup check cannot redirect publication or overwrite anything', async () => {
  const r = await rig();
  try {
    const parent = join(r.base, 'parent'); const keys = join(parent, 'keys'); mkdirSync(keys, { recursive: true, mode: 0o700 }); chmodSync(parent, 0o700); chmodSync(keys, 0o700);
    const dir = new CredentialDirectory(keys);
    const bots = new ManagedBots(r.store, dir, { fetchToken: async (id) => secret(id), now: () => r.clock.t, log: (s) => r.logs.push(s) }, OWNER, 1800_000);
    await bots.init(ME); assert.equal(bots.available, true);
    // Swap: the checked tree moves away and a link to another private tree takes its place.
    const attacker = join(r.base, 'attacker'); mkdirSync(join(attacker, 'keys'), { recursive: true, mode: 0o700 }); chmodSync(attacker, 0o700); chmodSync(join(attacker, 'keys'), 0o700);
    writeFileSync(join(attacker, 'keys', '9.token'), 'attacker-owned', { mode: 0o600 });
    renameSync(parent, join(r.base, 'moved')); symlinkSync(attacker, parent);
    await bots.command('/managedbot new Acme_bot');
    assert.equal(await bots.event(ev(9, 'Acme_bot')), 'managed-event-bound-failed');
    const rec = r.store.data.managedBots!.bots[0];
    assert.deepEqual([rec.status, rec.reason], ['failed', 'credential-dir-unsafe']);
    assert.deepEqual(readdirSync(join(attacker, 'keys')), ['9.token']); assert.equal(readFileSync(join(attacker, 'keys', '9.token'), 'utf8'), 'attacker-owned');
    assert.deepEqual(readdirSync(join(r.base, 'moved', 'keys')), []);
    assert.ok(!r.everything().includes('SENTINEL') && !r.everything().includes(r.base));
    // A restart now reports the directory as unavailable instead of pretending to work.
    const again = new ManagedBots(r.store, dir, { fetchToken: async () => secret(1), now: () => r.clock.t, log: () => {} }, OWNER, 1800_000);
    await again.init(ME); assert.deepEqual([again.available, again.unavailableReason], [false, 'credential-dir-unsafe']);
  } finally { r.done(); }
});

test('credential directory paths must be canonical: no empty, dot or dot-dot components, no root', () => {
  for (const bad of ['/', '//', '/a//b', '/a/./b', '/a/b/', '/a/../b', 'relative', '', '/a\0b']) assert.throws(() => new CredentialDirectory(bad), (e: any) => e instanceof ManagedBotError && e.code === 'credential-dir-invalid', JSON.stringify(bad));
  new CredentialDirectory('/srv/keys');
});

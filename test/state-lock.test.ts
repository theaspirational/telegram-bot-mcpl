import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type ChildProcess, fork, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { processStart } from '../src/state-lock.js';
import { Store } from '../src/state.js';

const worker = fileURLToPath(new URL(`./state-lock-worker.${import.meta.url.endsWith('.ts') ? 'ts' : 'js'}`, import.meta.url));
const ended = spawnSync(process.execPath, ['-e', '']).pid;
function fixture(name = 'state.json') {
  const dir = mkdtempSync(join(tmpdir(), 'telegram-lock-'));
  const file = join(dir, name);
  return { dir, file, lock: `${file}.lock`, remove: () => rmSync(dir, { recursive: true, force: true }) };
}
/** A lock as an earlier version leaves it, an hour ago unless told otherwise. */
function leave(lock: string, pid?: string, secondsAgo = 3600): void {
  mkdirSync(lock);
  const at = new Date(Date.now() - secondsAgo * 1000);
  if (pid !== undefined) { writeFileSync(`${lock}/pid`, pid); utimesSync(`${lock}/pid`, at, at); }
  utimesSync(lock, at, at);
}
function starts(f: ReturnType<typeof fixture>): void {
  const store = new Store(f.file);
  assert.equal(readFileSync(f.lock, 'utf8').split('\n')[0], String(process.pid));
  store.close();
  assert.deepEqual(readdirSync(f.dir), [], 'neither the lock nor anything from the takeover stays');
}

test('state lock: a start takes over from an owner that is gone', () => {
  for (const pid of [String(ended), `${ended}\nsome start`, '', undefined]) {
    const f = fixture();
    try {
      leave(f.lock, pid); starts(f);
      // This version's lock is a file. One without a pid is what a power cut left, so nobody has to wait for it.
      writeFileSync(f.lock, pid ?? '\0\0'); starts(f);
    } finally { f.remove(); }
  }
});

test('state lock: the longest state file name that worked before still works', () => {
  for (const name of ['s'.repeat(240), 's'.repeat(250), 'й'.repeat(125), '😀'.repeat(62)]) {
    const f = fixture(name);
    try { starts(f); writeFileSync(f.lock, String(ended)); writeFileSync(join(f.dir, `${`${name}.lock`.slice(0, 60)}.takeover`), String(ended)); starts(f); } finally { f.remove(); }
  }
});

test('state lock: a filesystem without hard links is named as the reason', (t) => {
  const f = fixture();
  t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' }); });
  syncBuiltinESMExports();
  try {
    assert.throws(() => new Store(f.file), /^Error: cannot create .*state\.json\.lock, which needs a filesystem with hard links: EPERM/);
    assert.deepEqual(readdirSync(f.dir), []);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); f.remove(); }
});

test('state lock: a lock that names no process is left alone until it is 10 seconds old', () => {
  for (const pid of [undefined, '', 'x']) for (const [secondsAgo, free] of [[0, false], [7, false], [13, true], [-7, false], [-3600, true]] as const) {
    const f = fixture();
    try {
      leave(f.lock, pid, secondsAgo);
      if (free) { starts(f); continue; }
      const before = statSync(f.lock).mtimeMs;
      assert.throws(() => new Store(f.file), /^Error: state ownership lock exists: .* names no process yet, so a start of an earlier version may be in progress; .* 10 seconds, try again then$/);
      assert.deepEqual(readdirSync(f.dir), ['state.json.lock']);
      assert.deepEqual(readdirSync(f.lock), pid === undefined ? [] : ['pid']);
      assert.equal(statSync(f.lock).mtimeMs, before, 'a refused start does not make it younger');
    } finally { f.remove(); }
  }
});

test('state lock: a takeover that was itself cut short does not block the next one', () => {
  const f = fixture();
  try { leave(f.lock, String(ended)); for (const turn of ['.takeover', '.takeover1']) writeFileSync(f.lock + turn, String(ended)); starts(f); } finally { f.remove(); }
});

test('state lock: a deep row of takeovers cut short does not block the next one', () => {
  const f = fixture('語'.repeat(80)); // Three bytes each, so the names of the turns are as long as they get.
  try {
    writeFileSync(f.lock, String(ended));
    for (let depth = 0; depth < 200; depth++) writeFileSync(join(f.dir, `${'語'.repeat(60)}.takeover${depth || ''}`), String(ended));
    starts(f);
  } finally { f.remove(); }
});

test('state lock: a reused pid is not the owner, a living owner is', { skip: process.platform === 'win32' }, async () => {
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await once(other, 'spawn');
  try {
    const start = processStart(other.pid!)!;
    for (const [pid, secondsAgo, refused] of [
      // Earlier versions stored no start. After a clock step the lock looks older than its owner, so the times say nothing.
      [`${other.pid}`, 3600, /process \d+ is running and .* names it without its start time, as earlier versions did; .*remove that directory if it is something else/],
      [`${other.pid}`, 0, /as earlier versions did/],
      [`${other.pid}\n${start} earlier`, 0, undefined],
      [`${other.pid}\n${start}`, undefined, /process \d+ is running and owns/],
    ] as const) {
      const f = fixture();
      try {
        if (secondsAgo === undefined) writeFileSync(f.lock, pid); else leave(f.lock, pid, secondsAgo);
        if (!refused) { starts(f); continue; }
        assert.throws(() => new Store(f.file), (e: Error) => e.message.startsWith(`state ownership lock exists: process ${other.pid} `) && refused.test(e.message));
        assert.equal(readFileSync(secondsAgo === undefined ? f.lock : `${f.lock}/pid`, 'utf8'), pid);
        assert.deepEqual(readdirSync(f.dir), ['state.json.lock']);
      } finally { f.remove(); }
    }
  } finally { other.kill('SIGKILL'); }
});

test('state lock: an owner under another user lives', (t) => {
  const f = fixture();
  t.mock.method(process, 'kill', () => { throw Object.assign(new Error('not permitted'), { code: 'EPERM' }); });
  try {
    leave(f.lock, String(process.pid));
    assert.throws(() => new Store(f.file), /ownership lock exists/);
  } finally { f.remove(); }
});

test('state lock: a second close leaves the next owner alone', () => {
  const f = fixture();
  try {
    const first = new Store(f.file); first.close();
    const next = new Store(f.file); first.close();
    assert.throws(() => new Store(f.file), /ownership lock/);
    next.close();
  } finally { f.remove(); }
});

test('state lock: the start tells processes apart, by /proc and by ps', { skip: process.platform === 'win32' }, () => {
  const byPs = processStart(process.pid, 'darwin')!;
  assert.ok(Math.abs(Date.parse(`${byPs} UTC`) - (Date.now() - process.uptime() * 1000)) < 5000, byPs);
  for (const platform of [process.platform, 'darwin'] as const) {
    assert.equal(processStart(process.pid, platform), processStart(process.pid, platform));
    assert.notEqual(processStart(process.pid, platform), processStart(1, platform));
    assert.equal(processStart(ended, platform), undefined);
  }
});

test('state lock: of simultaneous starts exactly one wins', async () => {
  const fixtures = Array.from({ length: 40 }, fixture);
  const workers = Array.from({ length: 5 }, () => fork(worker, { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }));
  const message = async (w: ChildProcess) => (await Promise.race([once(w, 'message'), once(w, 'exit').then(() => { throw new Error('a start crashed'); })]))[0];
  try {
    for (const [i, f] of fixtures.entries()) {
      if (i % 5 < 3) leave(f.lock, [String(ended), '', undefined][i % 5]);
      if (i % 5 === 3) for (const lock of [f.lock, `${f.lock}.takeover`]) writeFileSync(lock, String(ended));
    }
    await Promise.all(workers.map(message));
    const results = Promise.all(workers.map(async (w) => (await message(w) as { won: string[] }).won));
    for (const w of workers) w.send({ files: fixtures.map((f) => f.file), at: Date.now() + 100 });
    const won = (await results).flat();
    for (const [i, f] of fixtures.entries()) assert.equal(won.filter((file) => file === f.file).length, 1, `case ${i}`);
  } finally { for (const w of workers) w.kill('SIGKILL'); for (const f of fixtures) f.remove(); }
});

/** A process that starts on the state file and, if told to, stops right before its nth call on the lock's directory. */
class Start {
  readonly child: ChildProcess;
  private lines: string[] = [];
  private ended = false;
  private wake = () => {};
  constructor(file: string, { pauseAt = 0, earlier = false } = {}) {
    this.child = fork(worker, [file, String(pauseAt), earlier ? 'earlier' : ''], { stdio: ['pipe', 'pipe', 'inherit', 'ipc'] });
    this.child.stdout!.setEncoding('utf8').on('data', (data: string) => { this.lines.push(...data.split('\n').filter(Boolean)); this.wake(); });
    this.child.once('close', () => { this.ended = true; this.wake(); });
  }
  /** 'paused <call>', 'owns' or 'refused: <reason>'. */
  async says(): Promise<string> {
    while (!this.lines.length && !this.ended) await new Promise<void>((resolve) => { this.wake = resolve; });
    return this.lines.shift() ?? 'ended';
  }
  /** From the pause, or from owning the lock to its release and the end. */
  async goOn(): Promise<string> { this.child.stdin!.write('\n'); return this.says(); }
  async kill(): Promise<void> { if (this.child.exitCode !== null || this.child.signalCode) return; const exit = once(this.child, 'exit'); this.child.kill('SIGKILL'); await exit; }
}

test('state lock: a start paused before it publishes does not replace a later one', async () => {
  const f = fixture(); const all: Start[] = []; const start = (options = {}) => { const s = new Start(f.file, options); all.push(s); return s; };
  try {
    let paused: Start; let pauseAt = 1;
    do paused = start({ pauseAt: pauseAt++ }); while (!/linkSync|owns/.test(await paused.says()));
    assert.ok(!existsSync(f.lock), 'there is no lock without a name to take');
    const second = start(); assert.equal(await second.says(), 'owns'); assert.equal(await second.goOn(), 'released');
    const earlier = start({ earlier: true, pauseAt: 2 }); assert.match(await earlier.says(), /^paused writeFileSync/);
    assert.match(await paused.goOn(), /^refused: .*names no process yet/);
    assert.equal(await earlier.goOn(), 'owns');
    assert.match(await start().says(), /^refused: .*as earlier versions did/);
  } finally { await Promise.all(all.map((s) => s.kill())); f.remove(); }
});

test('state lock: a takeover paused or killed at any call leaves one owner at most, and a lock the next start can take', async () => {
  const attempt = async (pauseAt: number, kill: boolean, directory: boolean): Promise<boolean> => {
    const f = fixture(); const all: Start[] = []; const start = (options = {}) => { const s = new Start(f.file, options); all.push(s); return s; };
    try {
      if (directory) leave(f.lock, String(ended)); else writeFileSync(f.lock, String(ended));
      const first = start({ pauseAt }); const said = await first.says();
      if (said === 'owns') return false;
      if (kill) {
        await first.kill();
        // Killed between the two steps that remove an earlier version's directory, it leaves one that names nobody.
        if (existsSync(f.lock) && statSync(f.lock).isDirectory()) utimesSync(f.lock, 1e9, 1e9);
        assert.equal(await start().says(), 'owns', `killed at ${said}`);
      } else {
        const others = [start(), start({ earlier: true })];
        const won = [...await Promise.all(others.map((s) => s.says())), await first.goOn()].filter((answer) => answer === 'owns');
        assert.equal(won.length, 1, `paused at ${said}`);
      }
      return true;
    } finally { await Promise.all(all.map((s) => s.kill())); f.remove(); }
  };
  await Promise.all([[false, false], [false, true], [true, false], [true, true]].map(async ([kill, directory]) => {
    let pauseAt = 1; while (await attempt(pauseAt, kill, directory)) pauseAt++;
    assert.ok(pauseAt > 10, `${pauseAt}`);
  }));
});

test('startup: stderr names the reason, without quoting the state', () => {
  const f = fixture();
  const source = import.meta.url.endsWith('.ts');
  const cli = fileURLToPath(new URL(`../src/index.${source ? 'ts' : 'js'}`, import.meta.url));
  const token = '100:ABCDEFGHIJKLMNOPQRSTUV_fake';
  const start = (env = {}) => spawnSync(process.execPath, [...source ? ['--import', 'tsx'] : [], cli], { env: { TELEGRAM_BOT_TOKEN: token, TELEGRAM_ALLOWED_CHAT_IDS: '9', TELEGRAM_STATE_FILE: f.file, ...env }, encoding: 'utf8', timeout: 10000 });
  try {
    leave(f.lock, String(process.pid));
    const refused = start();
    assert.equal(refused.status, 1); assert.match(refused.stderr, new RegExp(`startup failed: state ownership lock exists: process ${process.pid} is running`));
    rmSync(f.lock, { recursive: true });
    writeFileSync(f.file, 'PRIVATE');
    const corrupt = start();
    assert.match(corrupt.stderr, /startup failed: state is corrupt or unsupported \(not valid JSON\)/); assert.ok(!corrupt.stderr.includes('PRIVATE'));
    assert.ok(!existsSync(f.lock));
    assert.match(start({ TELEGRAM_ALLOWED_CHAT_IDS: '' }).stderr, /startup failed: TELEGRAM_ALLOWED_CHAT_IDS must be/);
  } finally { f.remove(); }
});

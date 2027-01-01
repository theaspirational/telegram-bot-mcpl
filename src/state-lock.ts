import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { linkSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const ENDED = 'ended';
const UNNAMED_MS = 10000;
const TRIES = 10;

/** When a process started, as the system words it: tells it from a later one with the same pid. Undefined when the system does not say. */
export function processStart(pid: number, platform: NodeJS.Platform = process.platform): string | undefined {
  try {
    if (platform === 'win32') return;
    if (platform === 'linux') {
      // The name in the second field may hold spaces and parentheses; the third field is the state, the 22nd the start in ticks since boot.
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (fields[0] === 'Z' || fields[0] === 'X') return ENDED;
      return `${readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()} ${fields[19]}`;
    }
    return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { PATH: '/bin:/usr/bin', LC_ALL: 'C', TZ: 'UTC' }, stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim() || undefined;
  } catch { return; }
}

function runs(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH'; } // EPERM: it runs under another user.
}

/** A lock as found. The owner is its pid and, on a second line, its start. Earlier versions made a directory and then wrote the pid into it. */
interface Found { directory: boolean; changed: number; owner?: string; }
function look(lock: string): Found | undefined {
  const at = statSync(lock, { throwIfNoEntry: false });
  if (!at) return;
  const found: Found = { directory: at.isDirectory(), changed: at.mtimeMs };
  try { return { ...found, owner: readFileSync(found.directory ? `${lock}/pid` : lock, 'utf8') }; }
  catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    if (code === 'ENOENT' && found.directory) return found;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return; // It went while we looked.
    throw e;
  }
}

/** Why the lock is not free, undefined when it is. In doubt the owner lives. */
function refusal(lock: string, { directory, changed, owner }: Found): string | undefined {
  const [first, started] = (owner ?? '').split('\n');
  const pid = Number(first);
  if (!Number.isSafeInteger(pid) || pid < 1) {
    // Our file is never seen without its pid, except after a power cut.
    if (!directory || Math.abs(Date.now() - changed) >= UNNAMED_MS) return;
    return `${lock} names no process yet, so a start of an earlier version may be in progress; a start takes it over once it has been like that for ${UNNAMED_MS / 1000} seconds, try again then`;
  }
  if (!runs(pid)) return;
  const now = processStart(pid);
  if (now === ENDED || started && now && started !== now) return;
  if (!directory) return `process ${pid} is running and owns ${lock}; stop it, or remove the lock if that process is not this connector`;
  return `process ${pid} is running and ${lock} names it without its start time, as earlier versions did; stop it if it is this connector, remove that directory if it is something else`;
}

/**
 * The lock is a file that names its owner. It is written under another name and then linked: a link appears
 * in one step with its content and replaces nothing, and the mkdir of an earlier version fails on it.
 */
export function takeLock(lock: string): void {
  const directory = dirname(lock);
  const mine = join(directory, `.telegram-mcpl-${process.pid}-${randomBytes(4).toString('hex')}`);
  try {
    writeFileSync(mine, [process.pid, processStart(process.pid)].filter(Boolean).join('\n'), { mode: 0o600, flag: 'wx' });
    // Cut, so that it fits wherever the lock does. State files that come to share a turn only refuse a start while the other is taken over.
    claim(mine, lock, join(directory, `${basename(lock).slice(0, 60)}.takeover`));
  } finally { rmSync(mine, { force: true }); }
}

/**
 * A lock whose owner is gone is removed only by the holder of the turn, which is a lock too and so outlives a crash.
 * An owner that is gone does not come back: if the lock is unchanged once we have the turn, nobody else can change it
 * before we remove it, however long that takes.
 * The turns are numbered: starts killed while holding one can leave a row of any depth, and its names must stay short.
 */
function claim(mine: string, lock: string, turns: string, depth = 0): void {
  const turn = `${turns}${depth || ''}`;
  for (let left = TRIES; left; left--) {
    try { linkSync(mine, lock); return; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw new Error(`cannot create ${lock}, which needs a filesystem with hard links: ${(e as Error).message}`); }
    const found = look(lock);
    if (!found) continue;
    const reason = refusal(lock, found);
    if (reason) throw new Error(`state ownership lock exists: ${reason}`);
    claim(mine, turn, turns, depth + 1);
    try { if (isDeepStrictEqual(look(lock), found)) remove(lock, found); } finally { releaseLock(turn); }
  }
  throw new Error(`state ownership lock exists: ${lock} did not come free in ${TRIES} tries; try again, or remove it if no connector uses it`);
}

function remove(lock: string, { directory, owner }: Found): void {
  if (!directory) return rmSync(lock, { force: true });
  if (owner !== undefined) rmSync(`${lock}/pid`, { force: true });
  try { rmdirSync(lock); } catch { /* The start that made it has named itself after all. */ }
}

export function releaseLock(lock: string): void {
  rmSync(lock, { force: true });
}

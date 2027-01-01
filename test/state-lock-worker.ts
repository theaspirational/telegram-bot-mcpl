// With arguments: one start that can be paused, see Start in state-lock.test.ts. Without: takes each state file at the
// same instant as its siblings, and keeps what it won until the parent disconnects.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname } from 'node:path';
import { Store } from '../src/state.js';

const [file, pauseAt, earlier] = process.argv.slice(2);
const say = (line: string) => fs.writeSync(1, `${line.replace(/\s+/g, ' ')}\n`);
const wait = () => fs.readSync(0, Buffer.alloc(1));

if (file) {
  let calls = 0;
  for (const name of ['mkdirSync', 'writeFileSync', 'linkSync', 'statSync', 'readFileSync', 'rmSync', 'rmdirSync'] as const) {
    const call = fs[name] as (...args: unknown[]) => unknown;
    (fs as unknown as Record<string, typeof call>)[name] = (...args) => {
      if (String(args[0]).startsWith(dirname(file)) && ++calls === Number(pauseAt)) { say(`paused ${name}`); wait(); }
      return call(...args);
    };
  }
  syncBuiltinESMExports();
  try {
    let close = () => fs.rmSync(`${file}.lock`, { recursive: true, force: true });
    // What earlier versions did.
    if (earlier) { fs.mkdirSync(`${file}.lock`); fs.writeFileSync(`${file}.lock/pid`, String(process.pid)); }
    else { const store = new Store(file); close = () => store.close(); }
    say('owns'); wait(); close(); say('released');
  } catch (e) { say(`refused: ${(e as Error).message}`); }
  process.exit();
}

process.on('message', ({ files, at }: { files: string[]; at: number }) => {
  const won = files.filter((file, i) => {
    while (Date.now() < at + i * 20) { /* Spin: a timer is too coarse. */ }
    try { new Store(file); return true; }
    catch (e) { if (!/ownership lock/.test(String(e))) throw e; return false; }
  });
  process.send!({ won });
});
process.send!({ ready: true });

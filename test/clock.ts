import type { TypingClock } from '../src/typing.js';

export const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
export class Clock implements TypingClock {
  time = 0; private id = 0;
  jobs = new Map<number, { at: number; callback: () => void }>();
  now(): number { return this.time; }
  set(callback: () => void, ms: number): number { const id = ++this.id; this.jobs.set(id, { at: this.time + ms, callback }); return id; }
  clear(timer: unknown): void { this.jobs.delete(timer as number); }
  async advance(ms: number): Promise<void> {
    const end = this.time + ms;
    while (true) {
      const next = [...this.jobs].filter(([, job]) => job.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      this.time = next[1].at; this.jobs.delete(next[0]); next[1].callback(); await settle();
    }
    this.time = end; await settle();
  }
}

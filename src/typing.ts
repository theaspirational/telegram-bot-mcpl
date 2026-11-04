import { TelegramFailure } from './telegram.js';

export const TYPING_REFRESH_MS = 4000;
export const TYPING_LEASE_MS = 12000;
export const TYPING_REQUEST_MS = 3000;
export interface TypingClock {
  now(): number;
  set(callback: () => void, ms: number): unknown;
  clear(timer: unknown): void;
}
export const typingClock: TypingClock = {
  now: () => performance.now(),
  set: (callback, ms) => { const timer = setTimeout(callback, ms); timer.unref(); return timer; },
  clear: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};
interface Episode { lastHost: number; capped: boolean; reported: boolean; }
interface Flight { abort: AbortController; deadline?: unknown; }
interface Target {
  episode?: Episode; nextSend: number; retryUntil: number; timer?: unknown; flight?: Flight;
}
export interface TypingAddress { chatId: number; threadId: number; }

/** Cosmetic activity has no output queue and never renews its own Host lease. */
export class Typing {
  private targets = new Map<string, Target>();
  private disposed = false;
  constructor(
    private address: (id: string) => TypingAddress,
    private send: (address: TypingAddress, signal: AbortSignal) => Promise<unknown>,
    private report: (error: unknown) => void,
    private clock: TypingClock = typingClock,
  ) {}
  start(id: string): void {
    if (this.disposed) return;
    this.address(id);
    const now = this.clock.now();
    let target = this.targets.get(id);
    if (!target) {
      if (this.targets.size >= 500) return;
      target = { nextSend: now, retryUntil: 0 }; this.targets.set(id, target);
    }
    if (target.episode && now - target.episode.lastHost >= TYPING_LEASE_MS) this.end(target);
    if (!target.episode) { target.episode = { lastHost: now, capped: false, reported: false }; target.nextSend = now; }
    else target.episode.lastHost = now;
    this.step(id, target);
  }
  stop(id: string): void {
    const target = this.targets.get(id);
    if (!target) return;
    this.end(target); this.step(id, target);
  }
  stopAll(): void { for (const id of this.targets.keys()) this.stop(id); }
  dispose(): void {
    this.disposed = true;
    for (const target of this.targets.values()) {
      this.end(target);
      if (target.timer !== undefined) this.clock.clear(target.timer);
      if (target.flight?.deadline !== undefined) this.clock.clear(target.flight.deadline);
    }
    this.targets.clear();
  }
  private end(target: Target): void {
    target.episode = undefined;
    target.flight?.abort.abort();
    if (target.flight?.deadline !== undefined) { this.clock.clear(target.flight.deadline); target.flight.deadline = undefined; }
    if (target.timer !== undefined) { this.clock.clear(target.timer); target.timer = undefined; }
  }
  private step(id: string, target: Target): void {
    if (this.disposed || this.targets.get(id) !== target) return;
    if (target.timer !== undefined) { this.clock.clear(target.timer); target.timer = undefined; }
    const now = this.clock.now();
    let episode = target.episode;
    if (episode && now >= episode.lastHost + TYPING_LEASE_MS) { this.end(target); episode = undefined; }
    if (episode && !episode.capped) {
      let address: TypingAddress;
      try { address = this.address(id); }
      catch { this.stop(id); return; }
      if (!target.flight && now >= Math.max(target.nextSend, target.retryUntil)) {
        target.nextSend = now + TYPING_REFRESH_MS;
        this.pulse(id, target, episode, address);
      }
    }
    const deadlines: number[] = [];
    if (episode) {
      deadlines.push(episode.lastHost + TYPING_LEASE_MS);
      if (!episode.capped) {
        if (!target.flight) deadlines.push(Math.max(target.nextSend, target.retryUntil));
      }
    } else if (target.retryUntil > now) deadlines.push(target.retryUntil);
    else if (!target.flight) { this.targets.delete(id); return; }
    if (deadlines.length) target.timer = this.clock.set(() => { target.timer = undefined; this.step(id, target); }, Math.min(Math.max(1, Math.min(...deadlines) - now), 2147483647));
  }
  private pulse(id: string, target: Target, episode: Episode, address: TypingAddress): void {
    const flight: Flight = { abort: new AbortController() };
    target.flight = flight;
    flight.deadline = this.clock.set(() => { flight.deadline = undefined; flight.abort.abort(); }, TYPING_REQUEST_MS);
    // Retain a cancelled flight until its promise settles: even an abort-ignoring transport cannot overlap a replacement.
    void Promise.resolve().then(() => {
      if (this.disposed || target.episode !== episode || flight.abort.signal.aborted) return;
      this.address(id);
      return this.send(address, flight.abort.signal);
    }).catch((error: unknown) => {
      // A cancelled generation's Telegram rate limit still applies to replacement requests for this target.
      if (!this.disposed && this.targets.get(id) === target && error instanceof TelegramFailure && error.code === 429 && Number.isFinite(error.retryAfter) && error.retryAfter! > 0) target.retryUntil = Math.max(target.retryUntil, this.clock.now() + error.retryAfter! * 1000);
      if (this.disposed || target.episode !== episode || flight.abort.signal.aborted) return;
      if (error instanceof TelegramFailure && error.code !== undefined && error.code >= 400 && error.code < 500 && error.code !== 429) episode.capped = true;
      if (!episode.reported) { episode.reported = true; this.report(error); }
    }).finally(() => {
      if (flight.deadline !== undefined) this.clock.clear(flight.deadline);
      if (target.flight === flight) target.flight = undefined;
      this.step(id, target);
    });
  }
}

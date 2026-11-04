import { Api, GrammyError } from 'grammy';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Config } from './config.js';
import type { Media } from './state.js';

const execute = promisify(execFile);
export class TelegramFailure extends Error {
  constructor(readonly code?: number, readonly retryAfter?: number, readonly notModified = false, readonly captionParseError = false) { super(code ? `Telegram request rejected (${code})` : 'Telegram request failed; delivery may be uncertain'); }
}
export class MediaFailure extends Error {
  constructor(message: string, readonly permanent: boolean) { super(message); }
}
export class Telegram {
  private abort = new AbortController();
  constructor(readonly config: Config, readonly api = new Api(config.token, { timeoutSeconds: 35 }), private fetcher: typeof fetch = fetch) {
    this.api.config.use((previous, method, payload, signal) => previous(method, payload, signal ?? this.abort.signal as Parameters<typeof this.api.raw.getUpdates>[1]));
  }
  close(): void { this.abort.abort(); }
  async call<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation(); }
    catch (e) { if (e instanceof GrammyError) throw new TelegramFailure(e.error_code, e.parameters.retry_after, e.error_code === 400 && /^Bad Request: message is not modified(?::|$)/i.test(e.description), e.error_code === 400 && /can't parse entities/i.test(e.description)); throw new TelegramFailure(); }
  }
  async download(media: Media, check: () => void): Promise<Buffer> {
    check();
    if (media.size !== undefined && media.size > this.config.maxMediaBytes) throw new MediaFailure('media exceeds configured size limit', true);
    let file;
    try { file = await this.call(() => this.api.raw.getFile({ file_id: media.fileId })); }
    catch (e) {
      const permanent = e instanceof TelegramFailure && e.code !== undefined && e.code >= 400 && e.code < 500 && e.code !== 429;
      throw new MediaFailure(e instanceof TelegramFailure ? e.message : 'Telegram getFile failed', permanent);
    }
    check();
    if ((file.file_size ?? 0) > this.config.maxMediaBytes) throw new MediaFailure('media exceeds configured size limit', true);
    const path = file.file_path;
    if (!path || !/^[A-Za-z0-9_./-]+$/.test(path) || path.startsWith('/') || path.split('/').some((s) => !s || s === '.' || s === '..')) throw new MediaFailure('Telegram returned a non-canonical file path', true);
    let response: Response;
    try { response = await this.fetcher(`https://api.telegram.org/file/bot${this.config.token}/${path}`, { redirect: 'error', signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(30000)]) }); }
    catch { throw new MediaFailure('Telegram media download failed', false); }
    try { check(); }
    catch (e) { await response.body?.cancel().catch(() => {}); throw e; }
    if (!response.ok || !response.body) { await response.body?.cancel(); throw new MediaFailure(`Telegram media download failed (${response.status})`, response.status >= 400 && response.status < 500 && response.status !== 429); }
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > this.config.maxMediaBytes) { await response.body.cancel(); throw new MediaFailure('media exceeds configured size limit', true); }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        check();
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        if (size > this.config.maxMediaBytes) throw new MediaFailure('media exceeds configured size limit', true);
        chunks.push(part.value);
      }
      check();
      return Buffer.concat(chunks);
    } catch (e) { await reader.cancel(); throw e instanceof Error && !e.message.includes(this.config.token) ? e : new MediaFailure('Telegram media read failed', false); }
    finally { reader.releaseLock(); }
  }
  async transcribe(bytes: Buffer): Promise<string> {
    const command = this.config.transcription;
    if (!command) throw new Error('local voice transcription is not configured');
    const dir = await mkdtemp(join(tmpdir(), 'telegram-mcpl-'));
    const file = join(dir, 'voice.ogg');
    try {
      await writeFile(file, bytes, { mode: 0o600 });
      const work = execute(command[0], [...command.slice(1), file], { signal: this.abort.signal, timeout: this.config.transcriptionTimeoutMs, maxBuffer: 1024 * 1024, killSignal: 'SIGKILL', encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG, TELEGRAM_WHISPER_MODEL: process.env.TELEGRAM_WHISPER_MODEL, HF_HOME: process.env.HF_HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME, OMP_NUM_THREADS: process.env.OMP_NUM_THREADS } });
      const closed = new Promise<void>((resolve) => work.child.once('close', () => resolve()));
      try {
        const { stdout } = await work;
        if (!stdout.trim()) throw new Error('empty transcript');
        return stdout.trim();
      } finally { await closed; }
    } catch { throw new Error('local voice transcription failed or timed out'); }
    finally { await rm(dir, { recursive: true, force: true }); }
  }
}
export function rich(text: string): { markdown: string } {
  if (!text.trim()) throw new Error('message content must not be empty');
  if ([...text].length > 32768) throw new Error('rich reply exceeds the 32768-character ceiling; send separate explicit messages');
  return { markdown: text };
}
export function imageType(bytes: Buffer): string | null {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  return null;
}

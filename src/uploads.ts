import { constants } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, win32 } from 'node:path';
import { InputFile } from 'grammy';
import type { Config } from './config.js';
import { descriptorName, descriptorPath, WINDOWS } from './descriptor-path.js';

// Only these deliberately authored messages may cross the tool error boundary.
export class UploadFailure extends Error {}
const MARKDOWN_HELP = 'MarkdownV2: *bold* _italic_; escape . - ! ( ) etc. with \\; GitHub **bold** is invalid; omit format for plain text';

export const UPLOAD_TOOL = {
  name: 'send_document',
  description: 'Upload one document into an exact authorized Telegram channel/topic. Supply content:{file:"relative/path"} under TELEGRAM_UPLOAD_ROOT OR content:{data:"base64",name:"file.ext"}. Optional replyTo must be known in this topic. Optional caption is plain text by default (1024 characters); format:html or format:markdown selects Telegram HTML or MarkdownV2 sent as written. ' + MARKDOWN_HELP + '. Captions are not rich messages. No URL/file_id uploads, automatic retries or fallback sends.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['channelId', 'content'], properties: {
    channelId: { type: 'string' }, replyTo: { type: 'integer', minimum: 1 }, caption: { type: 'string', maxLength: 1024 }, format: { enum: ['markdown', 'html'], description: MARKDOWN_HELP },
    content: { oneOf: [
      { type: 'object', additionalProperties: false, required: ['file'], properties: { file: { type: 'string', minLength: 1 } } },
      { type: 'object', additionalProperties: false, required: ['data', 'name'], properties: { data: { type: 'string' }, name: { type: 'string', minLength: 1 } } },
    ] },
  } }, _meta: { 'mcpl/class': ['comms'] },
};
export function uploadCap(config: Config): number {
  const cap = config.maxUploadBytes ?? 20 * 1024 * 1024;
  if (!Number.isSafeInteger(cap) || cap < 1 || cap > 50_000_000) throw new Error('invalid upload size cap (1–50000000 bytes)');
  return cap;
}
function filename(name: string): string {
  // ASCII only, no header metacharacters, separators, controls or unbounded header.
  return basename(name.replaceAll('\\', '/')).replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 128) || 'document';
}
function inside(root: string, path: string): boolean {
  const r = relative(root, path);
  return r !== '' && r !== '..' && !r.startsWith('../') && !r.startsWith('..\\') && !isAbsolute(r);
}
/** Windows: no link on the way, looked at after the file is open, and the open file is the one that the path names. */
async function onWindows(root: string, parts: string[]): Promise<FileHandle> {
  const path = join(root, ...parts);
  if (parts.some(part => /[:<>"|?*]|[. ]$/.test(part))) throw new UploadFailure('upload path refused: not a name of a file on Windows');
  const file = await open(path, constants.O_RDONLY);
  try {
    for (let n = 1; n <= parts.length; n++) if ((await lstat(join(root, ...parts.slice(0, n)))).isSymbolicLink()) throw new Error('a link');
    return file;
  } catch (e) { await file.close(); throw e; }
}
export async function documentFile(content: unknown, config: Config): Promise<InputFile> {
  const cap = uploadCap(config);
  if (!content || typeof content !== 'object' || Array.isArray(content)) throw new UploadFailure('content requires exactly one file or data/name');
  const c = content as Record<string, unknown>;
  let bytes: Buffer; let name: string;
  if (Object.keys(c).length === 2 && typeof c.data === 'string' && typeof c.name === 'string' && c.name.length) {
    if ((c.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(c.data))) throw new UploadFailure('upload data must be canonical base64');
    if (c.data.length > 4 * Math.ceil(cap / 3)) throw new UploadFailure(`upload exceeds configured size cap (${cap} bytes)`);
    bytes = Buffer.from(c.data, 'base64');
    if (bytes.toString('base64') !== c.data) throw new UploadFailure('upload data must be canonical base64');
    name = c.name;
  } else if (Object.keys(c).length === 1 && typeof c.file === 'string') {
    if (!config.uploadRoot) throw new UploadFailure('path uploads require TELEGRAM_UPLOAD_ROOT (no upload root configured)');
    const parts = c.file.split('/');
    if (isAbsolute(c.file) || win32.isAbsolute(c.file) || c.file.includes('\\') || c.file.includes('\0') || parts.some(p => !p || p === '.' || p === '..')) throw new UploadFailure('upload path refused: absolute paths or traversal are not allowed');
    // Descriptor-relative traversal (descriptor-path.ts): each ancestor is pinned before opening
    // its child, O_NOFOLLOW on EVERY component. Never reopen a checked pathname.
    try {
      const root = await realpath(config.uploadRoot);
      const handles: FileHandle[] = WINDOWS ? [await onWindows(root, parts)] : [await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)];
      try {
        if (!WINDOWS) for (const [index, part] of parts.entries()) {
          const last = index === parts.length - 1;
          const handle = await open(`${await descriptorPath(handles.at(-1)!)}/${part}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | (last ? 0 : constants.O_DIRECTORY));
          handles.push(handle);
        }
        const file = handles.at(-1)!;
        if (!inside(root, await descriptorName(file, join(root, ...parts)))) throw new UploadFailure('upload path refused: outside the upload root');
        const stat = await file.stat();
        if (!stat.isFile()) throw new UploadFailure('upload path refused: not a regular file');
        if (stat.size > cap) throw new UploadFailure(`upload exceeds configured size cap (${cap} bytes)`);
        // Bounded read also handles a file growing after fstat (never readFile).
        const chunks: Buffer[] = []; let size = 0;
        while (true) {
          const chunk = Buffer.alloc(Math.min(65536, cap + 1 - size));
          const { bytesRead } = await file.read(chunk);
          if (!bytesRead) break;
          size += bytesRead;
          if (size > cap) throw new UploadFailure(`upload exceeds configured size cap (${cap} bytes)`);
          chunks.push(chunk.subarray(0, bytesRead));
        }
        bytes = Buffer.concat(chunks); name = parts.at(-1)!;
      } finally { await Promise.all(handles.map(h => h.close())); }
    } catch (e) {
      if (e instanceof UploadFailure) throw e;
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') throw new UploadFailure('upload file not found');
      throw new UploadFailure('upload path refused: symlink, non-directory component or inaccessible path');
    }
  } else throw new UploadFailure('content requires exactly one file or data/name');
  if (!bytes.length) throw new UploadFailure('upload must be nonempty');
  if (bytes.length > cap) throw new UploadFailure(`upload exceeds configured size cap (${cap} bytes)`);
  return new InputFile(bytes, filename(name));
}

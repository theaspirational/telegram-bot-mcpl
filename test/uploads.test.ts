import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Api } from 'grammy';
// Lazy import keeps each new case independently red against the pre-upload baseline.
async function documentFile(content: unknown, config: Parameters<typeof import('../src/uploads.js').documentFile>[1]) {
  return (await import('../src/uploads.js')).documentFile(content, config);
}
import { readConfig } from '../src/config.js';

const env = { TELEGRAM_BOT_TOKEN: '100:ABCDEFGHIJKLMNOPQRSTUV_fake', TELEGRAM_ALLOWED_CHAT_IDS: '1000' };
const config = readConfig(env);

test('upload config enforces default and hard Bot API cap', () => {
  assert.equal(config.uploadRoot, undefined);
  assert.equal(config.maxUploadBytes, 20 * 1024 * 1024);
  for (const v of ['0', '-1', '50000001', 'NaN', '1.5']) assert.throws(() => readConfig({ ...env, TELEGRAM_MAX_UPLOAD_BYTES: v }));
  assert.equal(readConfig({ ...env, TELEGRAM_MAX_UPLOAD_BYTES: '50000000' }).maxUploadBytes, 50_000_000);
});

test('documentFile inline canonical base64 and all content/size refusals', async () => {
  for (const content of [undefined, {}, [], { data: 'eA==' }, { name: 'x' }, { data: 'eA==', name: 'x', file: 'x' }, { file: 'x', other: 1 }, { data: 'eA==', name: '' }, { data: '', name: 'x' }, { data: '!!!', name: 'x' }, { data: 'eA', name: 'x' }, { data: 'eB==', name: 'x' }, { data: 'eA==\n', name: 'x' }]) await assert.rejects(documentFile(content, config));
  await assert.rejects(documentFile({ file: 'x' }, config), /ROOT/);
  await assert.rejects(documentFile({ data: 'eHg=', name: 'x' }, { ...config, maxUploadBytes: 1 }), /cap/);
  await assert.rejects(documentFile({ data: 'eA==', name: 'x' }, { ...config, maxUploadBytes: 50_000_001 }), /cap/);
  assert.ok(await documentFile({ data: 'eA==', name: 'x' }, { ...config, maxUploadBytes: 1 }));
  const large = Buffer.alloc(1024 * 1024, 255);
  const result = await documentFile({ data: large.toString('base64'), name: 'large' }, config);
  assert.deepEqual(await result.toRaw(), large);
});

test('documentFile descriptor traversal rejects absolute, traversal, all symlinks, directories and over cap', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'uploads-'));
  const root = join(dir, 'root'); await mkdir(root); await mkdir(join(root, 'sub'));
  try {
    await writeFile(join(root, 'sub', 'ok.txt'), 'hello'); await writeFile(join(dir, 'secret'), 'secret');
    await symlink(join(dir, 'secret'), join(root, 'escape'));
    await symlink(join(root, 'sub', 'ok.txt'), join(root, 'internal'));
    await symlink(dir, join(root, 'ancestor'));
    const c = { ...config, uploadRoot: root, maxUploadBytes: 5 };
    assert.ok(await documentFile({ file: 'sub/ok.txt' }, c));
    for (const file of ['/etc/passwd', '../secret', 'sub/../../secret', 'sub/../sub/ok.txt', 'C:\\secret', '\\\\host\\file', 'sub\\ok.txt', 'escape', 'internal', 'ancestor/secret', 'sub', '.', '', 'sub//ok.txt', 'sub/./ok.txt', 'x\0y', 'missing']) await assert.rejects(documentFile({ file }, c), file);
    await assert.rejects(documentFile({ file: 'sub/ok.txt' }, { ...c, maxUploadBytes: 4 }), /cap/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('production grammY transport emits multipart with safe filename, binary bytes and serialized topic/reply/caption fields', async () => {
  const bytes = Buffer.from([0, 1, 2, 255, 13, 10]);
  for (const path of [false, true]) {
    const dir = await mkdtemp(join(tmpdir(), 'multipart-'));
    try {
      await writeFile(join(dir, 'sample.bin'), bytes);
      const document = await documentFile(path ? { file: 'sample.bin' } : { data: bytes.toString('base64'), name: '../bad"\r\nX: evil.bin' }, { ...config, uploadRoot: dir });
      let observed = false;
      const api = new Api(config.token, { fetch: (async (_url: unknown, init: any) => {
        observed = true;
        assert.match(init.headers['content-type'], /^multipart\/form-data; boundary=/);
        const chunks = []; for await (const chunk of init.body) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks);
        assert.ok(!body.toString().includes('filename="../'));
        const raw = body.toString('latin1');
        const field = (name: string) => raw.match(new RegExp('name="' + name + '"\\r\\n\\r\\n([^]*?)\\r\\n--'))?.[1];
        assert.equal(field('chat_id'), '1000'); assert.equal(field('message_thread_id'), '11');
        assert.equal(field('caption'), '<b>Hi</b>'); assert.equal(field('parse_mode'), 'HTML');
        assert.equal(field('reply_parameters'), '{"message_id":101}');
        const attachment = field('document')!.replace('attach://', '');
        const header = `name="${attachment}";filename=${path ? 'sample.bin' : 'bad___X__evil.bin'}\r\ncontent-type:application/octet-stream\r\n\r\n`;
        const start = body.indexOf(header); assert.ok(start > 0);
        assert.deepEqual(body.subarray(start + header.length, start + header.length + bytes.length), bytes);
        return new Response(JSON.stringify({ ok: true, result: { message_id: 901, date: 1, chat: { id: 1000, type: 'private' } } }));
      }) as any });
      await api.raw.sendDocument({ chat_id: 1000, message_thread_id: 11, document, caption: '<b>Hi</b>', parse_mode: 'HTML', reply_parameters: { message_id: 101 } }).catch((e) => { throw e.error ?? e; });
      assert.ok(observed);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
});

test('upload tool and format schema document concrete MarkdownV2 syntax', async () => {
  const { UPLOAD_TOOL } = await import('../src/uploads.js');
  const help = 'MarkdownV2: *bold* _italic_; escape . - ! ( ) etc. with \\; GitHub **bold** is invalid; omit format for plain text';
  assert.ok(UPLOAD_TOOL.description.includes(help));
  assert.equal(UPLOAD_TOOL.inputSchema.properties.format.description, help);
});

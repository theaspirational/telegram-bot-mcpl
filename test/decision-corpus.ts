import { createServer } from 'node:http';
const transport: Array<{method:string;body:string}> = [];
const wire: string[] = [];
const stateOutputs: string[] = [];
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Api, GrammyError } from 'grammy';
import type { Update } from 'grammy/types';
import { McplConnection, type JsonRpcRequest } from '@animalabs/mcpl-core';
import { buttons, readConfig, type Config } from '../src/config.js';
import { TelegramMcplServer } from '../src/server.js';
import { Store } from '../src/state.js';
import { BotGuard } from '../src/bot-guard.js';
import { Telegram } from '../src/telegram.js';
import type { TypingClock } from '../src/typing.js';
import { Clock, settle } from './clock.js';

const FAKE_TOKEN = '100:ABCDEFGHIJKLMNOPQRSTUV_fake';
// No override exercises readConfig's shipped default. The optional override runs the whole mock suite in both modes.
const testWakeEnv = process.env.TELEGRAM_TEST_WAKE_MODE === undefined ? {} : { TELEGRAM_BOT_WAKE: process.env.TELEGRAM_TEST_WAKE_MODE };
const GRANT = ['tools', 'channels.register', 'channels.lifecycle', 'channels.publish', 'channels.incoming', 'channels.streaming', 'pushEvents'];
const JPEG = Buffer.from([255, 216, 255, 224, 0, 4, 1, 2, 3, 255, 217]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, what: string, ms = 2500): Promise<void> {
  const deadline = performance.now() + ms;
  while (!check()) { if (performance.now() > deadline) throw new Error(`timed out: ${what}`); await sleep(5); }
}
function update(id: number, thread = 11, extra: Record<string, unknown> = {}): Update {
  return { update_id: id, message: { message_id: id + 100, date: 1700000000, message_thread_id: thread, chat: { id: 1000, type: 'private', first_name: 'Operator' }, from: { id: 9, is_bot: false, first_name: 'Operator' }, text: 'hello', ...extra } } as Update;
}
interface Options { noSleep?: boolean; beforeRegister?: (channels: Record<string, unknown>[]) => Promise<void>; mcpl?: boolean; apiResult?: (method: string, args: Record<string, unknown>, result: unknown) => unknown; topicAdmin?: boolean; typingClock?: TypingClock; managedNow?: () => number; file?: string; grant?: boolean; poll?: boolean; accept?: boolean | (() => boolean); registerAccept?: boolean; config?: Partial<Config>; beforeCall?: (method: string, args: Record<string, unknown>, signal?: Parameters<Api['raw']['getUpdates']>[1]) => Promise<void>; download?: typeof fetch; files?: Record<string, { file_path: string; file_size: number }>; groupType?: string; memberStatus?: string; }
async function harness(opts: Options = {}) {
  const dir = opts.file ? undefined : mkdtempSync(join(tmpdir(), 'telegram-mcpl-test-'));
  const file = opts.file ?? join(dir!, 'state.json');
  const config: Config = { ...readConfig({ TELEGRAM_BOT_TOKEN: FAKE_TOKEN, ...(process.env.CORPUS_EXPLICIT_OFF ? {TELEGRAM_DECISION_RECORDING:'off',TELEGRAM_DECISION_AUTO_PIN:'0'} : {}), ...testWakeEnv, ...(opts.config?.botWake ? { TELEGRAM_BOT_WAKE: opts.config.botWake } : {}), TELEGRAM_ALLOWED_CHAT_IDS: '1000', TELEGRAM_ALLOWED_USER_IDS: '9', TELEGRAM_STATE_FILE: file, TELEGRAM_PREVIEW_MS: '50', TELEGRAM_ALBUM_QUIET_MS: '20' }), ...opts.config };
  const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  const prepared = new Map<string, unknown[]>();
  const loopback = createServer((req,res)=>{
    let body=''; req.setEncoding('utf8'); req.on('data',chunk=>body+=chunk);
    req.on('end',()=>{ const method=req.url!.split('/').at(-1)!; transport.push({method,body}); const result=prepared.get(method)!.shift();res.setHeader('content-type','application/json');res.end(JSON.stringify(result)); });
  });
  await new Promise<void>(resolve=>loopback.listen(0,'127.0.0.1',resolve));
  const api = new Api(FAKE_TOKEN,{apiRoot:`http://127.0.0.1:${(loopback.address() as any).port}`});
  let sentId = 900;
  const botMessages = new Map<string, Record<string, unknown>>();
  const batches: Update[][] = [];
  api.config.use(async (_previous, method, payload, signal) => {
    const args = (payload ?? {}) as Record<string, unknown>;
    calls.push({ method, args: structuredClone(args) });
    if (opts.beforeCall) await opts.beforeCall(method, args, signal);
    let result: unknown = true;
    if (method === 'getMe') result = { id: 100, is_bot: true, first_name: 'Test', username: 'TestBot', has_topics_enabled: true };
    if (method === 'getChat') result = { id: args.chat_id, type: opts.groupType ?? 'supergroup', title: 'Trusted test group', is_forum: true };
    if (method === 'createForumTopic') result = { message_thread_id: ++sentId, name: args.name, icon_color: args.icon_color ?? 7322096, ...(args.icon_custom_emoji_id ? { icon_custom_emoji_id: args.icon_custom_emoji_id } : {}), is_name_implicit: false };
    if (method === 'getForumTopicIconStickers') result = [{ file_id: 'topic-icon', file_unique_id: 'icon', type: 'custom_emoji', custom_emoji_id: '123' }];
    if (method === 'getChatMember') result = { user: { id: 100, is_bot: true, first_name: 'Test' }, status: opts.memberStatus ?? (opts.topicAdmin ? 'administrator' : 'member'), is_member: false, can_manage_topics: !!opts.topicAdmin, can_delete_messages: !!opts.topicAdmin, can_pin_messages: !!opts.topicAdmin };
    if (method === 'sendRichMessage') {
      result = { message_id: ++sentId, date: 1700000000, chat: Number(args.chat_id) < 0 ? { id: args.chat_id, type: 'supergroup', title: 'Group' } : { id: args.chat_id, type: 'private', first_name: 'Operator' }, from: { id: 100, is_bot: true, first_name: 'Test' }, ...(args.message_thread_id ? { message_thread_id: args.message_thread_id } : {}), rich_message: args.rich_message, ...(args.reply_markup ? { reply_markup: args.reply_markup } : {}) };
      botMessages.set(`${args.chat_id}:${sentId}`, result as Record<string, unknown>);
    }
    if (method === 'editMessageText') {
      const key = `${args.chat_id}:${args.message_id}`; const previous = botMessages.get(key);
      const keyboard = args.reply_markup === undefined ? previous?.reply_markup : (args.reply_markup as any).inline_keyboard.length ? args.reply_markup : undefined;
      result = { message_id: args.message_id, date: 1700000000, edit_date: 1700000001, chat: { id: args.chat_id, type: 'private', first_name: 'Operator' }, from: { id: 100, is_bot: true, first_name: 'Test' }, ...(previous?.message_thread_id ? { message_thread_id: previous.message_thread_id } : {}), ...(args.text !== undefined ? { text: args.text } : { rich_message: args.rich_message }), ...(keyboard ? { reply_markup: keyboard } : {}) };
      botMessages.set(key, result as Record<string, unknown>);
    }
    if (method === 'getFile') result = { file_id: args.file_id, file_unique_id: 'unique', file_size: 11, file_path: 'photos/file_0.jpg', ...opts.files?.[String(args.file_id)] };
    if (method === 'getUpdates') {
      if (batches.length) result = batches.shift();
      else return new Promise((_resolve, reject) => { signal?.addEventListener('abort', () => reject(new Error('aborted'))); if (signal?.aborted) reject(new Error('aborted')); });
    }
    const queue=prepared.get(method)??[];queue.push({ok:true,result:opts.apiResult?opts.apiResult(method,args,result):result});prepared.set(method,queue);return _previous(method,payload,signal);
  });
  const fetched: string[] = [];
  const fetcher: typeof fetch = opts.download ?? (async (url) => { fetched.push(String(url)); return new Response(JPEG, { headers: { 'content-length': String(JPEG.length) } }); });
  const store = new Store(file);
  const logs: string[] = [];
  const server = new TelegramMcplServer(config, store, new Telegram(config, api, fetcher), (s) => logs.push(s), opts.typingClock, opts.managedNow);
  const incoming: Array<Record<string, any>> = [];
  const registered: Array<Record<string, unknown>> = [];
  const requests: JsonRpcRequest[] = [];
  const toServer = new PassThrough(); const toHost = new PassThrough();
  toHost.on('data', chunk => wire.push(Buffer.from(chunk).toString()));
  const host = McplConnection.fromStreams(toHost, toServer);
  const desiredOpen = new Map<string, boolean>();
  const hostRequest = host.sendRequest.bind(host);
  host.sendRequest = (method, params, timeout) => {
    if ((method === 'channels/close' || method === 'channels/open') && typeof (params as any)?.channelId === 'string') desiredOpen.set((params as any).channelId, method === 'channels/open');
    return hostRequest(method, params, timeout);
  };
  host.requestTimeout = 1500;
  host.on('error', () => {});
  const connector = McplConnection.fromStreams(toServer, toHost);
  connector.on('error', () => {});
  host.on('request', async (req) => {
    requests.push(req);
    if (req.method === 'channels/register') {
      const channels = (req.params as { channels: Record<string, unknown>[] }).channels;
      registered.push(...channels);
      if (opts.beforeRegister) await opts.beforeRegister(channels);
      for (const c of channels) if (c.initiallyOpen && desiredOpen.get(String(c.id)) !== false) void host.sendRequest('channels/open', { channelId: c.id, type: 'telegram' }).catch(() => {});
      host.sendResponse(req.id, { results: channels.map((c) => ({ id: c.id, accepted: opts.registerAccept ?? true })) });
    } else if (req.method === 'channels/incoming') {
      const messages = (req.params as { messages: Record<string, any>[] }).messages;
      incoming.push(...messages);
      host.sendResponse(req.id, { results: messages.map((m) => ({ messageId: m.messageId, accepted: typeof opts.accept === 'function' ? opts.accept() : opts.accept ?? true })) });
    } else host.sendError(req.id, -32601, 'unexpected server request');
  });
  const served = server.serve(connector, opts.poll ?? false);
  const initialized: any = await host.sendRequest('initialize', { protocolVersion: '2024-11-05', capabilities: opts.mcpl === false ? {} : { experimental: { mcpl: { version: '0.5' } } }, clientInfo: { name: 'test', version: '0' } });
  host.sendNotification('notifications/initialized');
  if (opts.noSleep) { await host.sendRequest('ping', {}); await settle(); }
  else await until(() => store.data.botId === 100, 'getMe');
  async function grant(capabilities = GRANT) { return host.sendRequest('featureSets/update', { effectiveCapabilities: capabilities }); }
  if (opts.grant !== false && opts.mcpl !== false) await grant();
  async function learn(id = 1, thread = 11) { await server.receive([update(id, thread)]); await until(() => incoming.some((m) => m.channelId.endsWith(`:${thread}`)), 'learn channel'); }
  async function publish(text = '**Final**', thread = 11, conversationId = 'conversation') { return host.sendRequest('channels/publish', { channelId: `telegram:100:1000:${thread}`, conversationId, content: [{ type: 'text', text }] }); }
  return { initialized, dir, file, config, calls, fetched, store, logs, server, host, incoming, requests, registered, batches, served, grant, learn, publish,
    async close(clean = true) { toServer.end(); await served; host.close(); loopback.closeAllConnections(); await new Promise<void>(resolve=>loopback.close(()=>resolve())); stateOutputs.push(readFileSync(file,'utf8')); if (dir && clean) rmSync(dir, { recursive: true, force: true }); },
  };
}


const receipts: unknown[]=[];
const realNow = Date.now; Date.now = () => 1800000000000; Math.random = () => 0.25;
const h = await harness({ config: process.env.CORPUS_EXPLICIT_OFF ? { decisionRecording: 'off' } as any : {} });
try {
  await h.learn();
  await h.host.sendRequest('tools/list', {});
  const id = 'telegram:100:1000:11';
  for (const format of [undefined, 'markdown', 'html']) for (const rows of [undefined, [[{text:'A', callback_data:'mcpl:decision:v1:agent'}, {text:'B',callback_data:'same'}, {text:'B2',callback_data:'same'}, {text:'Unicode',callback_data:'é'.repeat(32)}]]]) {
    const result: any = await h.host.sendRequest('tools/call', {name:'send_message',arguments:{channelId:id,text:format === 'html' ? '<b>Question</b>' : '**Question**', ...(format ? {format}:{}), ...(rows ? {buttons:rows}:{})}});
    const messageId = JSON.parse(result.content[0].text).messageId;
    await h.host.sendRequest('tools/call', {name:'reply_message',arguments:{channelId:id,messageId,text:'Reply',...(format ? {format}:{}),...(rows ? {buttons:rows}:{})}});
    for (const buttons of [[[ {text:'Choose',callback_data:'choice'} ]], []]) await h.host.sendRequest('tools/call',{name:'set_buttons',arguments:{channelId:id,messageId,buttons}});
    for (const content of [{text:'plain'}, {text:'*bold*',parse_mode:'Markdown'}, {text:'*bold*',parse_mode:'MarkdownV2'}, {text:'<b>bold</b>',parse_mode:'HTML'}, {text:'😀x',entities:[{type:'bold',offset:2,length:1}]}, {rich_message:{markdown:'native'}}, {rich_message:{html:'<b>native</b>'},reply_markup:{inline_keyboard:[[{text:'URL',url:'https://example.com/'}]]}}, {text:'clear',reply_markup:{inline_keyboard:[]}}]) await h.host.sendRequest('tools/call', {name:'edit_message',arguments:{channelId:id,messageId,...content}});
    for (const silent of [undefined,true,false]) await h.host.sendRequest('tools/call', {name:'pin_message',arguments:{channelId:id,messageId,...(silent === undefined ? {} : {silent})}});
    await h.host.sendRequest('tools/call', {name:'unpin_message',arguments:{channelId:id,messageId}});
    await h.host.sendRequest('tools/call', {name:'add_reaction',arguments:{channelId:id,messageId,emoji:'👍'}});
    await h.host.sendRequest('tools/call', {name:'remove_reaction',arguments:{channelId:id,messageId}});
  }
  await h.publish();
  const r: any = await h.host.sendRequest('tools/call', {name:'send_message',arguments:{channelId:id,text:'Choice',buttons:[[{text:'A',callback_data:'mcpl:decision:v1:legacy'}]]}});
  const messageId = JSON.parse(r.content[0].text).messageId;
  await h.server.receive([{update_id:500,callback_query:{id:'legacy',from:{id:9,is_bot:false,first_name:'Operator'},chat_instance:'x',data:'mcpl:decision:v1:legacy',message:{message_id:messageId,date:0,chat:{id:1000,type:'private',first_name:'Operator'}}}} as Update]);
  await until(() => h.incoming.some(m=>m.messageId==='callback:legacy'),'legacy callback');

  // Private main/topic routes and explicit/latest/empty button targeting.
  for(const thread of [0,99]){await h.learn(600+thread,thread);const channelId=`telegram:100:1000:${thread}`;await h.host.sendRequest('tools/call',{name:'send_message',arguments:{channelId,text:'Route',buttons:[[{text:'A',callback_data:'a'}]]}});await h.host.sendRequest('tools/call',{name:'set_buttons',arguments:{channelId,buttons:[]}});}
  h.host.sendNotification('channels/outgoing/chunk',{channelId:id,conversationId:'draft',inferenceId:'fixed',index:0,delta:'Preview'});
  await until(()=>h.calls.some(c=>c.method==='sendRichMessageDraft'),'draft transport');
  await (h.server as any).output.get(id);
  h.host.sendNotification('channels/outgoing/complete',{channelId:id,conversationId:'draft',inferenceId:'fixed'});
  await h.host.sendRequest('channels/close',{channelId:id});
  await assert.rejects(h.host.sendRequest('tools/call',{name:'send_message',arguments:{channelId:id,text:'closed'}}));
  receipts.push({calls:h.calls,incoming:h.incoming});

} finally { await h.close(); }
// Ack failure, bot/command exclusions, host rejection/retry, and group routing.
let accepting=true;
const g=await harness({config:{allowedChats:new Set([-1000])},topicAdmin:true,accept:()=>accepting,beforeCall:async method=>{if(method==='answerCallbackQuery')throw new Error('mock failure');}});
try{
 const chat={id:-1000,type:'supergroup',title:'Group'};const actor={id:9,is_bot:false,first_name:'Operator'};
 await g.server.receive([{update_id:1,message:{message_id:101,date:1700000000,message_thread_id:11,chat,from:actor,text:'hello'}} as Update]);
 await until(()=>g.incoming.length===1,'group learn');const id='telegram:100:-1000:11';
 const sent:any=await g.host.sendRequest('tools/call',{name:'send_message',arguments:{channelId:id,text:'Group choice',buttons:[[{text:'A',callback_data:'a'}]]}});const messageId=JSON.parse(sent.content[0].text).messageId;
 for(const silent of [undefined,true,false])await g.host.sendRequest('tools/call',{name:'pin_message',arguments:{channelId:id,messageId,...(silent===undefined?{}:{silent})}});await g.host.sendRequest('tools/call',{name:'unpin_message',arguments:{channelId:id,messageId}});
 const cb=(update_id:number,from:any=actor)=>({update_id,callback_query:{id:`group-${update_id}`,from,chat_instance:'x',data:'a',message:{message_id:messageId,date:0,chat}}} as Update);
 accepting=false;await g.server.receive([cb(2)]);await until(()=>g.incoming.some(m=>m.messageId==='callback:group-2'),'rejected group callback');
 accepting=true;for(const p of g.store.data.pending)p.nextAttempt=0;await until(()=>g.store.data.pending.length===0,'retry accepted');
 await g.server.receive([cb(3,{id:9,is_bot:true,first_name:'Bot'}),cb(4,{id:77,is_bot:false,first_name:'Denied'})]);await until(()=>g.store.data.pending.length===0,'excluded actors');
 // Binding mismatch and exact/misleading not-modified errors are separate fixtures below.
 receipts.push({calls:g.calls,incoming:g.incoming});
}finally{await g.close();}
for(const failure of ['binding','400','not-modified','misleading']){
 const e=await harness({beforeCall:async method=>{if(method==='editMessageText'&&failure!=='binding')throw new GrammyError('mock',{ok:false,error_code:400,description:failure==='not-modified'?'Bad Request: message is not modified':failure==='misleading'?'Bad Request: other message is not modified in description':'Bad Request: invalid'},method,{});},apiResult:(method,args,result)=>method==='editMessageText'&&failure==='binding'?{...result as any,message_id:1}:result});
 try{await e.learn();const r:any=await e.host.sendRequest('tools/call',{name:'send_message',arguments:{channelId:'telegram:100:1000:11',text:'Before'}});const messageId=JSON.parse(r.content[0].text).messageId;await e.host.sendRequest('tools/call',{name:'edit_message',arguments:{channelId:'telegram:100:1000:11',messageId,text:'After'}}).catch(()=>{});receipts.push({calls:e.calls,incoming:e.incoming});}finally{await e.close();}
}
// Owner-command-looking callbacks stay consumed, never ordinary agent actions.
const owner=await harness({config:{ownerUserId:9,allowedChats:new Set([9]),allowedUsers:new Set([9])}});
try{
 const chat={id:9,type:'private',first_name:'Operator'};const actor={id:9,is_bot:false,first_name:'Operator'};
 await owner.server.receive([{update_id:1,message:{message_id:101,date:1700000000,chat,from:actor,text:'hello'}} as Update]);await until(()=>owner.incoming.length===1,'owner learn');
 const sent:any=await owner.host.sendRequest('tools/call',{name:'send_message',arguments:{channelId:'telegram:100:9:0',text:'Owner action',buttons:[[{text:'Command-shaped',callback_data:'/bots wake any'}]]}});const messageId=JSON.parse(sent.content[0].text).messageId;
 await owner.server.receive([{update_id:2,callback_query:{id:'owner-command',from:actor,chat_instance:'x',data:'/bots wake any',message:{message_id:messageId,date:0,chat}}} as Update]);await until(()=>owner.store.data.pending.length===0,'owner control consumed');
 receipts.push({calls:owner.calls,incoming:owner.incoming});
}finally{await owner.close();}
// Rejected ordinary callbacks survive restart without modifying the event.
const retryDir=mkdtempSync(join(tmpdir(),'decision-parity-pending-'));const retryFile=join(retryDir,'state.json');
let retryAccept=true;const retry=await harness({file:retryFile,accept:()=>retryAccept});
try{
 await retry.learn();const r:any=await retry.host.sendRequest('tools/call',{name:'send_message',arguments:{channelId:'telegram:100:1000:11',text:'Retry choice',buttons:[[{text:'A',callback_data:'a'}]]}});const messageId=JSON.parse(r.content[0].text).messageId;retryAccept=false;await retry.server.receive([{update_id:2,callback_query:{id:'retry-callback',from:{id:9,is_bot:false,first_name:'Operator'},chat_instance:'x',data:'a',message:{message_id:messageId,date:0,chat:{id:1000,type:'private',first_name:'Operator'}}}} as Update]);await until(()=>retry.incoming.some(m=>m.messageId==='callback:retry-callback'),'initial rejected callback');
 (retry.store.data.pending[0] as any).decisionAdmission={kind:'restore',channelId:'not-authority'};retry.store.save();
 receipts.push({calls:retry.calls,incoming:retry.incoming});
}finally{await retry.close(false);}
const pendingInput=readFileSync(retryFile,'utf8');
const retried=await harness({file:retryFile});try{for(const p of retried.store.data.pending)p.nextAttempt=0;await until(()=>retried.store.data.pending.length===0,'restart host acceptance');receipts.push({calls:retried.calls,incoming:retried.incoming});}finally{await retried.close(false);rmSync(retryDir,{recursive:true,force:true});}
// Default-button publish and policy revocation while an explicit edit is queued.
const defaults=await harness({config:{defaultButtons:{inline_keyboard:[[{text:'Default',callback_data:'default'}]]}}});
try{await defaults.learn();await defaults.publish('Default buttons');receipts.push({calls:defaults.calls,incoming:defaults.incoming});}finally{await defaults.close();}
for(const close of [false,true]){
 let release!:()=>void;const held=new Promise<void>(r=>release=r);let entered=false;
 const raced=await harness({beforeCall:async method=>{if(method==='editMessageText'){entered=true;await held;}}});
 try{
  await raced.learn();const id='telegram:100:1000:11';const r:any=await raced.host.sendRequest('tools/call',{name:'send_message',arguments:{channelId:id,text:'Race'}});const messageId=JSON.parse(r.content[0].text).messageId;
  const edit=raced.host.sendRequest('tools/call',{name:'edit_message',arguments:{channelId:id,messageId,text:'Submitted'}});
  await until(()=>entered,'edit submitted');
  if(close)await raced.host.sendRequest('channels/close',{channelId:id});else await raced.grant([]);
  release();await edit;receipts.push({calls:raced.calls,incoming:raced.incoming});
 }finally{release();await raced.close();}
}
// The same valid optional-state bytes are supplied to baseline and off candidate.
const dir=mkdtempSync(join(tmpdir(),'decision-parity-restart-'));const file=join(dir,'state.json');
const before=await harness({file});
try{await before.learn();const r:any=await before.host.sendRequest('tools/call',{name:'send_message',arguments:{channelId:'telegram:100:1000:11',text:'Question',buttons:[[{text:'A',callback_data:'a'}]]}});const messageId=JSON.parse(r.content[0].text).messageId;const now=Date.now()-8*86400000;before.store.data.sent.find(s=>s.messageId===messageId)!.callbacks=[];(before.store.data as any).decisions={records:[{channelId:'telegram:100:1000:11',messageId,botId:100,chatId:1000,threadId:11,source:{text:'Question'},markup:{inline_keyboard:[[{text:'A',callback_data:'a'}]]},enrolled:true,generation:'A'.repeat(22),token:'B'.repeat(22),phase:'decided',chosen:'a',created:now,expires:now+7*86400000,touched:now,lastUpdate:1,pin:'none'}],tombstones:[],outbox:[]};before.store.save();receipts.push({calls:before.calls,incoming:before.incoming});}finally{await before.close(false);}
const optionalInput=readFileSync(file,'utf8');
const after=await harness({file});try{await until(()=>after.registered.length===1,'optional state restart');await after.host.sendRequest('tools/list',{});await after.server.receive([{update_id:50,callback_query:{id:'disabled-restore',from:{id:9,is_bot:false,first_name:'Operator'},chat_instance:'x',data:'mcpl:decision:v1:'+'B'.repeat(22),message:{message_id:901,date:0,chat:{id:1000,type:'private',first_name:'Operator'}}}} as Update]);await until(()=>after.store.data.pending.length===0,'disabled control remains unrecognized');receipts.push({calls:after.calls,incoming:after.incoming});}finally{await after.close(false);rmSync(dir,{recursive:true,force:true});}
const unknownDir=mkdtempSync(join(tmpdir(),'decision-parity-unknown-'));const unknownFile=join(unknownDir,'state.json');
writeFileSync(unknownFile,JSON.stringify({...JSON.parse(optionalInput),decisions:{records:'invalid'}}));const unknownInput=readFileSync(unknownFile,'utf8');
const unknown=await harness({file:unknownFile});try{await unknown.host.sendRequest('tools/list',{});receipts.push({calls:unknown.calls,incoming:unknown.incoming});}finally{await unknown.close(false);rmSync(unknownDir,{recursive:true,force:true});}
writeFileSync(process.env.CORPUS_OUTPUT!,JSON.stringify({wire,transport,receipts,pendingInput,optionalInput,unknownInput,stateOutputs}));Date.now=realNow;

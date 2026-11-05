import { rawHtmlBoundarySources } from './decision-boundary-fixtures.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/state.js';
const load = () => import('../src/decisions.js');
const rows = {inline_keyboard:[[{text:'A',callback_data:'a'},{text:'B',callback_data:'b'}]]};
function state() {
 const dir=mkdtempSync(join(tmpdir(),'telegram-decision-'));const store=new Store(join(dir,'state.json'));
 const id='telegram:100:1000:0';store.data.botId=100;store.data.channels[id]={descriptor:{id,type:'telegram',address:{chatId:1000}},chatId:1000,threadId:0,kind:'private',subscribed:true} as any;
 return {store,id,close(){store.close();rmSync(dir,{recursive:true,force:true});}};
}

test('decision unit: callback bytes, unique values and callback-only enrollment',async()=>{
 const {decisionKeyboard,DECISION_PREFIX}=await load();
 assert.equal(Buffer.byteLength(DECISION_PREFIX+'x'.repeat(22)),39);
 assert.throws(()=>decisionKeyboard({inline_keyboard:[[{text:'A',callback_data:'é'.repeat(33)}]]}));
 assert.doesNotThrow(()=>decisionKeyboard({inline_keyboard:[[{text:'A',callback_data:'é'.repeat(32)}]]}));
 for(const markup of [{inline_keyboard:[]},{inline_keyboard:[[{text:'X',url:'https://example.com'}]]},{inline_keyboard:[[{text:'X',callback_data:DECISION_PREFIX+'a'}]]},{inline_keyboard:[[{text:'X',callback_data:'a'},{text:'Y',callback_data:'a'}]]}])assert.throws(()=>decisionKeyboard(markup as any));
});

test('decision unit: hostile labels are literal, latest-only and astral entities retain UTF-16 offsets',async()=>{
 const {renderDecision,decisionLabel}=await load();
 const hostile='[X]\\\nchosen: <b>@user</b>\u202e😀';
 const markup={inline_keyboard:[[{text:hostile,callback_data:'x'}]]};
 const source={text:'😀 Question',entities:[{type:'bold',offset:0,length:2}]} as any;
 const rendered=renderDecision(source,markup,'x');
 assert.equal(rendered.text,`😀 Question\n\n____\noptions: [${decisionLabel(hostile)}]\nchosen: [${decisionLabel(hostile)}]`);
 assert.equal((rendered.text!.match(/\nchosen:/g)??[]).length,1);
 assert.ok(rendered.text!.includes('\\[X\\]'));assert.ok(rendered.text!.includes('\\u{a}'));assert.ok(rendered.text!.includes('\\u{202e}'));
 assert.deepEqual(rendered.entities,source.entities);assert.deepEqual(renderDecision(source,markup),source);
 for(const rich of [{markdown:'**Question**'},{html:'<b>Question</b>'}]){
  const result=renderDecision({rich_message:{...rich,is_rtl:true,skip_entity_detection:true} as any},markup,'x');
  assert.ok(JSON.stringify(result).includes('&lt;b&gt;@user&lt;/b&gt;'));assert.equal(result.rich_message!.is_rtl,true);assert.equal(result.rich_message!.skip_entity_detection,true);
 }
 assert.equal(renderDecision(source,markup,'x').text,rendered.text);
});

test('decision unit: plain/rich ceilings differ and no truncation or unsafe append is allowed',async()=>{
 const {renderDecision,preflightDecision}=await load();
 const suffix=renderDecision({text:'x'},rows,'a').text!.length-1;
 for(const length of [4095,4096])assert.equal([...renderDecision({text:'😀'.repeat(length-suffix)},rows,'a').text!].length,length);
 for(const length of [1023,1024,1025])assert.throws(()=>preflightDecision({caption:'x'.repeat(length)} as any,rows));
 assert.throws(()=>renderDecision({text:'x'.repeat(4097-suffix)},rows,'a'));
 assert.doesNotThrow(()=>renderDecision({rich_message:{markdown:'x'.repeat(5000)}},rows,'a'));
 const added=[...(renderDecision({rich_message:{markdown:'x'}},rows,'a').rich_message as any).markdown].length-1;
 assert.equal([...(renderDecision({rich_message:{markdown:'x'.repeat(32768-added)}},rows,'a').rich_message as any).markdown].length,32768);
 assert.throws(()=>renderDecision({rich_message:{markdown:'x'.repeat(32769-added)}},rows,'a'));
 assert.throws(()=>renderDecision({rich_message:{markdown:'x'.repeat(32768)}},rows,'a'));
 for(const markdown of ['```\nunclosed','~~~\nunclosed','text `open','<details><summary>x</summary>hidden','[unclosed','text $open','text\\'])assert.throws(()=>preflightDecision({rich_message:{markdown}},rows));
 for(const html of ['<b>open','<pre>x','<details>hidden','<!-- comment','<b><i>x</b></i>'])assert.throws(()=>preflightDecision({rich_message:{html}},rows));
 for(const markdown of ['```\nclosed\n```','| A | B |\n|---|---|\n|1|2|','![media](https://example.com/photo.jpg)','<details><summary>x</summary>y</details>'])assert.doesNotThrow(()=>preflightDecision({rich_message:{markdown}},rows));
 assert.throws(()=>preflightDecision({} as any,rows));
});

test('decision unit: canonical formatted text requires a confirmed snapshot and preserves preview',async()=>{
 const {decisionSource}=await load();
 for(const parse_mode of ['HTML','Markdown','MarkdownV2']){
  assert.throws(()=>decisionSource({text:'formatted',parse_mode:parse_mode as any}));
  assert.deepEqual(decisionSource({text:'formatted',parse_mode:parse_mode as any,link_preview_options:{is_disabled:true}},{text:'😀 text',entities:[{type:'bold',offset:0,length:2}]}),{text:'😀 text',entities:[{type:'bold',offset:0,length:2}],link_preview_options:{is_disabled:true}});
 }
});

test('decision unit: durable generation/token binding, restart uncertainty, fixed expiry and tombstones',async()=>{
 const {Decisions,DECISION_PREFIX,DECISION_LIMITS,validateDecisions}=await load();const h=state();let now=1800000000000;
 try{
  h.store.sent({channelId:h.id,messageId:1,callbacks:['a','b']});const d=new Decisions(h.store,()=>now);const r=d.capture(h.id,1,{text:'Question'},rows,true);
  r.token=d.newToken();r.chosen='a';r.phase='decided';h.store.save();
  assert.equal(d.admission(h.id,1,DECISION_PREFIX+r.token)!.kind,'restore');
  assert.equal(d.admission(h.id,2,DECISION_PREFIX+r.token),undefined);assert.equal(d.admission(h.id,1,DECISION_PREFIX+'A'.repeat(22)),undefined);
  d.begin(r,50,'choice');d.restart();assert.equal(r.phase,'uncertain');assert.equal(d.outbox[0].code,'edit-uncertain');assert.equal(r.operation!.state,'failed');
  validateDecisions(h.store.data.decisions!,h.store.data);
  now+=DECISION_LIMITS.lifetime;assert.equal(d.get(h.id,1),undefined);assert.equal(d.admission(h.id,1,DECISION_PREFIX+r.token)!.kind,'expired');
  assert.equal((h.store.data.decisions!.tombstones[0] as any).enabledAtSend,true);
  assert.ok(!JSON.stringify(h.store.data.decisions!.tombstones).includes('Question'));
  h.store.data.sent=[];d.prune();assert.equal(h.store.data.decisions!.tombstones.length,0);
 }finally{h.close();}
});

test('decision unit: count/byte ceilings, fixed lifetime, Sent eviction and corrupt optional state',async()=>{
 const {Decisions,DECISION_LIMITS,validateDecisions}=await load();const h=state();let now=1800000000000;
 try{
  const d=new Decisions(h.store,()=>now);
  for(let i=1;i<=DECISION_LIMITS.records+1;i++){h.store.sent({channelId:h.id,messageId:i,callbacks:['a','b']});d.capture(h.id,i,{text:'Q'},rows,true);now++;}
  assert.equal(d.records.length,256);assert.equal(d.get(h.id,1),undefined);assert.ok(Buffer.byteLength(JSON.stringify(h.store.data.decisions))<=DECISION_LIMITS.bytes);
  const r=d.records[0];const expires=r.expires;d.begin(r,100,'choice');assert.equal(r.expires,expires);
  assert.throws(()=>d.capacity(DECISION_LIMITS.recordBytes+1));
  const noBot=structuredClone(h.store.data); noBot.botId=null; for(const record of noBot.decisions!.records)(record as any).botId=null; assert.throws(()=>validateDecisions(noBot.decisions!,noBot));
  const bad=structuredClone(h.store.data.decisions!);bad.records[0].expires++;assert.throws(()=>validateDecisions(bad,h.store.data));
  const bad2=structuredClone(h.store.data.decisions!);bad2.records[0].source={text:'Q',entities:[{type:'bold',offset:999,length:1}]};assert.throws(()=>validateDecisions(bad2,h.store.data));
  h.store.data.sent=[];d.prune();assert.equal(d.records.length,0);
  assert.ok(!readFileSync(h.store.file,'utf8').includes('actor'));
 }finally{h.close();}
});

test('decision unit: byte budget includes sources, tombstones and independently retried bounded diagnostics',async()=>{
 const {Decisions,DECISION_LIMITS}=await load();const h=state();
 try{
  const d=new Decisions(h.store,()=>1800000000000);
  for(let i=1;i<=70;i++){h.store.sent({channelId:h.id,messageId:i,callbacks:['a','b']});d.capture(h.id,i,{rich_message:{markdown:'😀'.repeat(32700)}},rows,true);}
  assert.ok(d.records.length<70,'8 MiB eviction rather than only record-count eviction');
  assert.ok(Buffer.byteLength(JSON.stringify(h.store.data.decisions))<=DECISION_LIMITS.bytes);
  for(let i=0;i<20;i++)d.status(h.id,70,`byte:${i}`,'edit-uncertain');
  assert.ok(Buffer.byteLength(JSON.stringify(h.store.data.decisions))<=DECISION_LIMITS.bytes);
  for(const r of d.records)r.expires=0;d.prune();
  for(let i=0;i<1100;i++)d.status(h.id,70,`update:${i}`,'edit-uncertain');
  assert.ok(d.outbox.length<=1000);assert.ok(Buffer.byteLength(JSON.stringify(h.store.data.decisions))<=DECISION_LIMITS.bytes);
  assert.ok(d.records.length<=256);
 }finally{h.close();}
});

test('decision unit: interrupted explicit edits suspend writes without enrolling a source-only candidate',async()=>{
 const {Decisions}=await load();const h=state();
 try{
  h.store.sent({channelId:h.id,messageId:1,callbacks:['a','b']});const d=new Decisions(h.store);const r=d.capture(h.id,1,{text:'Candidate'},rows,false);
  assert.equal((r as any).enrolled,false);(r as any).agentEditPending=true;d.restart();
  assert.equal(r.phase,'uncertain');assert.equal(d.admission(h.id,1,'a'),undefined);assert.equal(d.outbox[0].code,'edit-uncertain');
 }finally{h.close();}
});

test('decision unit: a confirmed nonmanaged agent callback wins over an old token tombstone',async()=>{
 const {Decisions,DECISION_PREFIX}=await load();const h=state();
 try{
  h.store.sent({channelId:h.id,messageId:1,callbacks:[]});const d=new Decisions(h.store);const r=d.capture(h.id,1,{text:'Question'},rows,true);r.token=d.newToken();r.chosen='a';r.phase='decided';const data=DECISION_PREFIX+r.token;
  d.capture(h.id,1,{text:'Agent callback'},{inline_keyboard:[[{text:'Agent action',callback_data:data}]]},false,r);
  h.store.sent({channelId:h.id,messageId:1,callbacks:[data]});assert.equal(d.admission(h.id,1,data),undefined);
 }finally{h.close();}
});

test('decision unit: off leaves unknown optional state uninterpreted; enabling validates fail closed',async()=>{
 const {Decisions}=await load();const h=state();
 try{
  (h.store.data as any).decisions={records:'invalid'};h.store.save();h.store.close();
  const original=readFileSync(h.store.file,'utf8');let off:Store|undefined;
  assert.doesNotThrow(()=>{off=new Store(h.store.file);});
  try{assert.equal(readFileSync(h.store.file,'utf8'),original);assert.throws(()=>new Decisions(off!));}finally{off?.close();}
 }finally{h.close();}
});

test('decision unit: outbox count pressure preserves another enrolled message reserved slot',async()=>{
 const {Decisions}=await load();const h=state();
 try{
  const d=new Decisions(h.store);for(const messageId of [1,2]){h.store.sent({channelId:h.id,messageId,callbacks:['a','b']});d.capture(h.id,messageId,{text:'Q'},rows,true);}
  h.store.data.decisions!.outbox=Array.from({length:999},(_,i)=>({id:`seed:${i}`,channelId:h.id,messageId:1,operationId:`update:${i}`,code:'edit-uncertain' as const,nextAttempt:0}));
  d.status(h.id,1,'overflow','edit-uncertain');d.status(h.id,2,'reserved','edit-uncertain');
  assert.ok(d.outbox.some(o=>o.messageId===2),'one reserved failure slot per enrolled message');assert.equal(d.outbox.length,1000);
 }finally{h.close();}
});

test('decision unit: combined byte budget includes durable callback admission metadata',async()=>{
 const {Decisions,DECISION_LIMITS,validateDecisions}=await load();const h=state();
 try{
  h.store.sent({channelId:h.id,messageId:1,callbacks:['a','b']});const d=new Decisions(h.store);const r=d.capture(h.id,1,{text:'Q'},rows,true);const s=h.store.data.decisions!;
  const base=Buffer.byteLength(JSON.stringify({...s,extra:''}));(s as any).extra='x'.repeat(DECISION_LIMITS.bytes-base-32);
  h.store.data.pending.push({update:{update_id:50,callback_query:{id:'test',from:{id:9,is_bot:false,first_name:'Operator'},chat_instance:'x',data:'a',message:{message_id:1,date:0,chat:{id:1000,type:'private',first_name:'Operator'}}}} as any,receivedAt:Date.now(),attempts:0,nextAttempt:0,decisionAdmission:{channelId:h.id,messageId:1,generation:r.generation,kind:'choice'}});
  assert.throws(()=>validateDecisions(s,h.store.data),'8 MiB includes admission metadata, not only source/outbox object');
 }finally{h.close();}
});

for (const phase of ['decided','uncertain'] as const) test(`decision fix: byte eviction retains bounded action hashes and requires exact ownership (${phase})`,async()=>{
 const {Decisions,DECISION_LIMITS,validateDecisions}=await load();const h=state();
 try{
  const d=new Decisions(h.store);h.store.sent({channelId:h.id,messageId:1,callbacks:['a','b']});const r=d.capture(h.id,1,{rich_message:{markdown:'x'.repeat(32000)}},rows,true);
  r.phase=phase;r.chosen='a';r.token=d.newToken();h.store.sent({channelId:h.id,messageId:1,callbacks:[]});
  const s=h.store.data.decisions!;const size=Buffer.byteLength(JSON.stringify({...s,extra:''}));(s as any).extra='x'.repeat(DECISION_LIMITS.bytes-size-18000);
  d.capacity(20000);assert.equal(d.get(h.id,1),undefined);
  assert.equal(d.admission(h.id,1,'a')?.kind,'choice');assert.equal(new Decisions(h.store).admission(h.id,1,'a')?.kind,'choice');assert.equal(d.admission(h.id,2,'a'),undefined);assert.equal(d.admission(h.id,1,'forged'),undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(s))<=DECISION_LIMITS.bytes);validateDecisions(s,h.store.data);
  d.capture(h.id,1,{text:'Replacement'},rows,false);assert.equal(d.admission(h.id,1,'a'),undefined,'explicit replacement retires evicted action authority');
  h.store.data.sent=[];d.prune();assert.equal(d.admission(h.id,1,'a'),undefined);assert.equal(s.tombstones.length,0);
 }finally{h.close();}
});


test('decision low2: bound trims tombstone bytes when no records remain',async()=>{
 const {Decisions,DECISION_LIMITS,validateDecisions}=await load();const h=state();
 try{
  h.store.sent({channelId:h.id,messageId:1,callbacks:[]});const d=new Decisions(h.store);
  const choiceHashes=Array.from({length:64},(_,i)=>i.toString(16).padStart(64,'0'));
  h.store.data.decisions={records:[],outbox:[],tombstones:Array.from({length:2000},(_,i)=>({enabledAtSend:true,channelId:h.id,messageId:1,generation:'A'.repeat(22),hash:i.toString(16).padStart(64,'0'),choiceHashes}))};
  const s=h.store.data.decisions;const oldest=s.tombstones[0];
  assert.ok(Buffer.byteLength(JSON.stringify(s))>DECISION_LIMITS.bytes);
  assert.doesNotThrow(()=>d.bound());
  assert.equal(d.records.length,0);assert.ok(s.tombstones.length>0 && s.tombstones.length<2000);
  assert.ok(!s.tombstones.includes(oldest),'oldest tombstones are discarded first');
  assert.ok(Buffer.byteLength(JSON.stringify(s))<=DECISION_LIMITS.bytes);validateDecisions(s,h.store.data);
 }finally{h.close();}
});

test('decision low4: persisted detached migrates to source only when enabled',async()=>{
 const {Decisions,validateDecisions}=await load();const h=state();let reopened:Store|undefined;
 try{
  h.store.sent({channelId:h.id,messageId:1,callbacks:['a','b']});const d=new Decisions(h.store);const r=d.capture(h.id,1,{text:'Candidate'},rows,false);
  (r as any).phase='detached';const expected={...structuredClone(r),phase:'source'};
  h.store.save();h.store.close();const original=readFileSync(h.store.file,'utf8');
  reopened=new Store(h.store.file);assert.equal((reopened.data.decisions!.records[0] as any).phase,'detached');
  assert.equal(readFileSync(h.store.file,'utf8'),original,'off does not rewrite optional state');
  const enabled=new Decisions(reopened);assert.deepEqual(enabled.records[0],expected);
  assert.equal(enabled.admission(h.id,1,'a'),undefined);validateDecisions(reopened.data.decisions!,reopened.data);
  const invalid=structuredClone(reopened.data.decisions!);(invalid.records[0] as any).phase='detached';
  assert.throws(()=>validateDecisions(invalid,reopened!.data),'detached is no longer a live phase');
  reopened.save();reopened.close();reopened=new Store(h.store.file);
  assert.deepEqual(new Decisions(reopened).records[0],expected,'migration survives the next save/reload');
  (reopened.data.decisions!.records[0] as any).phase='detached';reopened.data.decisions!.records[0].enrolled=true;
  assert.throws(()=>new Decisions(reopened!),'migration must not admit an invalid enrolled detached record');
 }finally{reopened?.close();h.close();}
});


test('decision capture: capacity failure rolls back evictions, tombstones and operation tokens',async()=>{
 const {Decisions,DECISION_LIMITS,DecisionError}=await load();const h=state();
 try{
  const d=new Decisions(h.store);
  for(const messageId of [1,2]){h.store.sent({channelId:h.id,messageId,callbacks:['a','b']});d.capture(h.id,messageId,{text:'Q'},rows,true);}
  const previous=d.records[0];previous.token=d.newToken();previous.operation={updateId:1,kind:'restore',state:'submitted',token:d.newToken()};
  const other=d.records[1];other.token=d.newToken();
  const s=h.store.data.decisions!;
  s.tombstones=[{enabledAtSend:true,channelId:h.id,messageId:1,generation:previous.generation,hash:'a'.repeat(64),choiceHashes:['b'.repeat(64)]}];
  const size=Buffer.byteLength(JSON.stringify({...s,extra:''}));(s as any).extra='x'.repeat(DECISION_LIMITS.bytes-size-18000);
  const before=structuredClone(s);
  assert.throws(()=>d.capture(h.id,1,{rich_message:{markdown:'x'.repeat(30000)}},rows,false,previous),(e:unknown)=>e instanceof DecisionError && e.code==='enrollment-skipped');
  assert.deepEqual({...h.store.data.decisions,extra:undefined},{...before,extra:undefined});assert.equal((h.store.data.decisions as any).extra,(before as any).extra);
  assert.equal(d.records[0],previous);assert.equal(d.records[1],other);
 }finally{h.close();}
});

test('decision bound: records plus fat tombstones terminate and keep enrolled questions',async()=>{
 const {Decisions,DECISION_LIMITS,validateDecisions}=await load();const h=state();
 try{
  const d=new Decisions(h.store);
  for(const messageId of [1,2,3]){h.store.sent({channelId:h.id,messageId,callbacks:['a','b']});d.capture(h.id,messageId,{text:'Q'},rows,messageId!==1);}
  const enrolled=d.records.filter(r=>r.enrolled);const s=h.store.data.decisions!;
  const choiceHashes=Array.from({length:64},(_,i)=>i.toString(16).padStart(64,'0'));
  s.tombstones=Array.from({length:2000},(_,i)=>({enabledAtSend:true,channelId:h.id,messageId:1,generation:'A'.repeat(22),hash:i.toString(16).padStart(64,'0'),choiceHashes}));
  const oldest=s.tombstones[0];assert.ok(Buffer.byteLength(JSON.stringify(s))>DECISION_LIMITS.bytes);
  assert.doesNotThrow(()=>d.bound());assert.deepEqual(d.records,enrolled);assert.equal(d.records[0],enrolled[0]);
  assert.ok(s.tombstones.length>0 && s.tombstones.length<2000);assert.ok(!s.tombstones.includes(oldest));
  assert.ok(Buffer.byteLength(JSON.stringify(s))+d.records.length*2048<=DECISION_LIMITS.bytes);validateDecisions(s,h.store.data);
 }finally{h.close();}
});

test('decision boundary: production inline code is opaque, including equal-length backtick runs',async t=>{
 const {preflightDecision,renderDecision}=await load();
 const production=`${'Context and proposed action. '.repeat(23)}Reference: \`[[msg:<id>]]\`.`;
 for(const [i,markdown] of [production,'Use `<щось>` / `<id>` here.','Use `<word>` here.','Use ``one ` <word> [ $ <!-- literal`` here.','Use \\``<id>` here.','Escaped \\` literal.','$x$ and $$y$$','```\n<id> [ $\n```','~~~\n<id>\n~~~'].entries()) await t.test(`opaque fixture ${i+1}`,()=>{
  assert.doesNotThrow(()=>preflightDecision({rich_message:{markdown}},rows),markdown);
  assert.equal((renderDecision({rich_message:{markdown}},rows,'a').rich_message as any).markdown,`${markdown}\n\n<pre>____\noptions: [A], [B]\nchosen: [A]</pre>`);
 });
});

test('decision boundary: conservative non-code HTML and unfinished constructs still fail closed',async()=>{
 const {preflightDecision,DecisionError}=await load();
 for(const markdown of ['Use <word> here.','Use <щось> here.','prefix ``open','prefix ``open`','prefix `open``','prefix `open','```\n<id>','~~~\n<id>','[open','text $open','text $$open','text $open$$','prefix \\``open','text\\']){
  assert.throws(()=>preflightDecision({rich_message:{markdown}},rows),(e:unknown)=>e instanceof DecisionError && e.code==='render-unsupported',markdown);
 }
 for(const html of ['<b>open','<pre>open','<code><id></code>'])assert.throws(()=>preflightDecision({rich_message:{html}},rows));
});


test('decision boundary: cross-line backticks never hide boundary syntax',async t=>{
 const {preflightDecision,DecisionError}=await load();
 const sources = [
  '`start\n\n<pre>\n`end',
  '`start\n\n<word>\n\n`end',
  'Use `one\ntwo <id>` here.',
  'Use `one\ntwo` here.',
  '`start\n<pre>\n`end',
  '``start\n<word>\n``end',
 ];
 for(const [i,markdown] of sources.entries()) await t.test(`refused cross-line fixture ${i+1}`,()=>{
  assert.throws(()=>preflightDecision({rich_message:{markdown}},rows),(e:unknown)=>e instanceof DecisionError && e.code==='render-unsupported',markdown);
 });
});


test('decision boundary: raw HTML disables inline opacity for all strict checks',async t=>{
 const {preflightDecision,DecisionError}=await load();
 for(const [i,markdown] of [...rawHtmlBoundarySources,'<hr> `[`','<hr> `$`','<hr> `<!--`','Use `<word>` then <','< then `<word>`','Use `<word>` then \n<','Use `<word>` then \\<'].entries()) await t.test(`refused raw HTML fixture ${i+1}`,()=>{
  assert.throws(()=>preflightDecision({rich_message:{markdown}},rows),(e:unknown)=>e instanceof DecisionError && e.code==='render-unsupported',markdown);
 });
 for(const markdown of ['<b>balanced</b> `plain`','<hr>\n```\n<pre> [ $\n```','```\n<hr>\n```\nUse `<word>` here.']) assert.doesNotThrow(()=>preflightDecision({rich_message:{markdown}},rows),markdown);
 for(const html of ['`<word>`','<hr> `<pre>`']) assert.throws(()=>preflightDecision({rich_message:{html}},rows));
});

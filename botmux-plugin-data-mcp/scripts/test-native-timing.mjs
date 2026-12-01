import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNativeTiming, safeNativeTiming, nativeTimingAudit, combineNativeTiming } from '../src/result-agent/native-timing.js';
import { ResultStore } from '../src/mcp/result-store.js';

let clock = 0;
const timing = createNativeTiming(() => clock);
clock = 10; timing.startTurn();
const a = timing.provider();
clock = 20; a.firstByte(); a.firstByte();
const b = timing.provider();
clock = 40; a.end(true); a.end(false);
clock = 50; b.end(false);
timing.item('item/started', { type:'commandExecution', id:'private-id', command:'must not escape' });
clock = 60; timing.item('item/started', { type:'fileChange', id:'second-private-id' });
clock = 70; timing.item('item/completed', { type:'commandExecution', id:'private-id', exitCode:1, durationMs:20 });
timing.item('item/completed', { type:'commandExecution', id:'private-id', exitCode:1, durationMs:20 });
clock = 90; timing.item('item/completed', { type:'fileChange', id:'second-private-id', status:'completed' });
timing.item('item/completed', { type:'agentMessage', id:'ignored', text:'must not escape' });
timing.endTurn();
const endSnapshot = timing.snapshot(); clock = 95; endSnapshot(); endSnapshot();
const values = timing.read();
assert.equal(values.nativeStartupMs,10);
assert.equal(values.nativeTurnMs,80);
assert.equal(values.nativeSnapshotMs,5);
assert.equal(values.nativeProviderTotalMs,60);
assert.equal(values.nativeProviderWallMs,40);
assert.equal(values.nativeProviderMaxMs,30);
assert.equal(values.nativeProviderCompletedCount,1);
assert.equal(values.nativeProviderFailedCount,1);
assert.equal(values.nativeProviderFirstByteCount,1);
assert.equal(values.nativeProviderFirstByteTotalMs,10);
assert.equal(values.nativeToolCount,2);
assert.equal(values.nativeToolFailedCount,1);
assert.equal(values.nativeToolWallMs,40);
assert.equal(values.nativeToolTotalMs,50);
assert.equal(values.nativeCommandExecutionMs,20);
assert.equal(values.nativeFileChangeCount,1);
assert.equal(values.nativeToolIncompleteCount,0);
const unfinished = timing.provider();
timing.item('item/started',{type:'commandExecution',id:'unfinished'});
clock = 100;
assert.equal(timing.read().nativeProviderIncompleteCount,1);
assert.equal(timing.read().nativeToolIncompleteCount,1);
unfinished.end(false);
assert.equal(timing.read().nativeProviderIncompleteCount,0);
assert.deepEqual(safeNativeTiming({nativeTurnMs:-1,nativeToolCount:'secret',nativeSnapshotMs:Infinity,command:'secret'}),{});
assert.deepEqual(nativeTimingAudit({nativeTurnMs:80,body:'secret'}),{native_turn_ms:80});
assert.deepEqual(combineNativeTiming({nativeTurnMs:80,nativeProviderMaxMs:30},{nativeTurnMs:20,nativeProviderMaxMs:10}),{nativeTurnMs:100,nativeProviderMaxMs:30});
assert.deepEqual(combineNativeTiming({nativeTurnMs:80},{promptTokens:40}),{nativeTurnMs:80});

const images = createNativeTiming(() => clock);
const privateImage = 'data:image/png;base64,PRIVATE_IMAGE_BYTES';
const imageInput = { input: [
  { role:'user', content:[{type:'input_image',image_url:privateImage}] },
  { type:'function_call_output', output:[{type:'input_image',file_id:'PRIVATE_FILE_ID'}] },
  { type:'function_call', arguments:JSON.stringify({type:'input_image',image_url:privateImage}), content:[{type:'input_image',image_url:privateImage}] },
  { role:'user', content:JSON.stringify({type:'input_image',image_url:privateImage}) },
  { role:'user', content:[{type:'input_text',text:privateImage},{type:'input_image',image_url:''}] },
] };
const withImages = images.provider(Buffer.from('protected body'), imageInput);
assert.equal(images.read().nativeProviderImagePartCount,2);
assert.equal(images.read().nativeProviderImageInFlightCount,1);
assert.equal(images.read().nativeProviderImageDispatchedCount,0);
withImages.dispatched(); withImages.dispatched();
withImages.firstByte(); // HTTP headers alone are not a completed image request.
assert.equal(images.read().nativeProviderImageCompletedCount,0);
withImages.end('completed'); withImages.end('failed');
images.provider(undefined,imageInput).end('failed');
for (const outcome of ['interrupted','cancelled','incomplete']) images.provider(undefined,imageInput).end(outcome);
images.provider(undefined,{input:'image-looking text'}).end('completed');
images.imageToolRequested('private-call'); images.imageToolRequested('private-call');
images.imageToolRequested(undefined); images.imageToolRequested('');
images.item('item/completed',{type:'imageView',id:'private-view',path:'/private/final.png'});
images.item('item/completed',{type:'imageView',id:'private-view',path:'/private/final.png'});
const imageCounts=images.read();
assert.equal(imageCounts.nativeImageToolRequestedCount,1);
assert.equal(imageCounts.nativeImageViewEventCount,1);
assert.equal(imageCounts.nativeProviderImageRequestCount,5);
assert.equal(imageCounts.nativeProviderImageDispatchedCount,1);
assert.equal(imageCounts.nativeProviderImagePartCount,10); // History parts, not unique files.
assert.equal(imageCounts.nativeProviderImageCompletedCount,1);
assert.equal(imageCounts.nativeProviderImageFailedCount,1);
assert.equal(imageCounts.nativeProviderImageUnconfirmedCount,3);
assert.equal(imageCounts.nativeProviderImageInFlightCount,0);
assert(!/PRIVATE|private|base64/u.test(JSON.stringify(imageCounts)));
assert.deepEqual(nativeTimingAudit({nativeImageViewEventCount:1,nativeProviderImagePartCount:'PRIVATE_IMAGE'}),{native_image_view_event_count:1});

const root=mkdtempSync(join(tmpdir(),'numeric-timing-audit-'));
try {
  const store=new ResultStore({pluginHome:root,secret:'x'.repeat(32)});
  store.audit({unionId:'on_test',appId:'cli_test',sessionId:'test'},'test','test',1,'result_agent_succeeded',1000,
    {...values,...Object.fromEntries(Object.entries(imageCounts).filter(([key])=>key.includes('Image'))),
      cachedPromptTokens:123,command:'must not escape',nativePrivateText:'must not escape'});
  const audit=JSON.parse(readFileSync(join(root,'active-results-v1/audit.jsonl'),'utf8'));
  assert.equal(audit.native_provider_image_request_count,5);
  assert.equal(audit.native_image_view_event_count,1);
  assert.equal(audit.native_provider_wall_ms,40);
  assert.equal(audit.native_tool_failed_count,1);
  assert.equal(audit.cached_prompt_tokens,123);
  assert(!JSON.stringify(audit).includes('must not escape'));
  assert(Object.keys(audit).filter(key=>key.startsWith('native_')).every(key=>Number.isSafeInteger(audit[key])));
} finally { rmSync(root,{recursive:true,force:true}); }
console.log('native timing: parallel intervals, duplicate events, failures, incomplete work and numeric-only audit passed');

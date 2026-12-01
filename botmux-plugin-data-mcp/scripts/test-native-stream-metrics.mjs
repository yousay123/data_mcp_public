import assert from 'node:assert/strict';
import { createNativeStreamMetrics } from '../src/result-agent/native-stream-metrics.js';
import { createNativeTiming } from '../src/result-agent/native-timing.js';

const event=(type,rest={})=>`event: ${type}\r\ndata: ${JSON.stringify({type,...rest})}\r\n\r\n`;
function observe(parts) {
  const seen={content:0,terminals:[],unobserved:0};
  const observer=createNativeStreamMetrics({onContent:()=>seen.content++,onTerminal:t=>seen.terminals.push(t),onUnobserved:()=>seen.unobserved++});
  for(const part of parts)observer.push(part);observer.finish();observer.finish();return seen;
}
const wire=Buffer.from(event('response.created')+event('response.output_text.delta',{delta:''})
  +event('response.output_text.delta',{delta:'字节边界'})+event('response.function_call_arguments.delta',{delta:'{}'})+event('response.completed'));
for(let i=0;i<=wire.length;i++)assert.deepEqual(observe([wire.subarray(0,i),wire.subarray(i)]),{content:1,terminals:['completed'],unobserved:0});
assert.deepEqual(observe([...wire].map(n=>Buffer.from([n]))),{content:1,terminals:['completed'],unobserved:0});
assert.deepEqual(observe([Buffer.from(event('response.incomplete'))]),{content:0,terminals:['incomplete'],unobserved:0});
assert.deepEqual(observe([Buffer.from(event('response.failed'))]),{content:0,terminals:['failed'],unobserved:0});
const huge=Buffer.from('data: '+JSON.stringify({type:'response.output_text.delta',delta:'X'.repeat(70000)})+'\r\n\r\n'+event('response.completed'));
for(const split of [100,65000,70000,huge.indexOf(Buffer.from('\r\n'))]){
  assert.deepEqual(observe([huge.subarray(0,split),huge.subarray(split)]),{content:0,terminals:['completed'],unobserved:1});
}
assert.deepEqual(observe([Buffer.from('data: invalid\n\n'+event('response.completed'))]),{content:0,terminals:['completed'],unobserved:1});
assert.deepEqual(observe([Buffer.from('event: response.completed\ndata: null\n\n')]),{content:0,terminals:[],unobserved:1});
assert.deepEqual(observe([Buffer.from('data: {"type":"response.completed"}')]),{content:0,terminals:[],unobserved:1});
assert.deepEqual(observe([Buffer.from('data: {"type":"response.completed"}\n')]),{content:0,terminals:[],unobserved:1});

let clock=0;const timing=createNativeTiming(()=>clock);
const first=timing.provider(Buffer.from('private-body'));
clock=5;first.firstByte();clock=20;first.firstContent();first.firstContent();clock=30;first.end('completed');first.end('cancelled');
const second=timing.provider(Buffer.from('private-body'));second.end('cancelled');
const third=timing.provider(Buffer.from('different'));third.end('interrupted');
for(const [id,cwd] of [['1','/task'],['2','/task'],['3','/other']]){
  timing.item('item/completed',{type:'commandExecution',id,command:'private command',cwd,exitCode:0});
}
timing.item('item/completed',{type:'commandExecution',id:'2',command:'private command',cwd:'/task',exitCode:0});
const counts=timing.read();
assert.equal(counts.nativeProviderFirstContentCount,1);assert.equal(counts.nativeProviderFirstContentTotalMs,20);
assert.equal(counts.nativeProviderRepeatCount,1);assert.equal(counts.nativeProviderSignatureCount,3);
assert.equal(counts.nativeProviderCompletedCount,1);assert.equal(counts.nativeProviderCancelledCount,1);
assert.equal(counts.nativeProviderInterruptedCount,1);assert.equal(counts.nativeProviderFailedCount,0);
assert.equal(counts.nativeCommandRepeatCount,1);assert.equal(counts.nativeCommandSignatureCount,3);
assert(!JSON.stringify(counts).includes('private'));
assert.equal(createNativeTiming(()=>0).read().nativeCommandRepeatCount,0);
const requested=[];
const imageObserver=createNativeStreamMetrics({onContent:()=>{},onTerminal:()=>{},onUnobserved:()=>{},onImageToolRequested:id=>requested.push(id)});
for(const [type,name,id] of [
  ['response.output_item.added','view_image','not-completed'],
  ['response.output_item.done','exec_command','not-image'],
  ['response.output_item.done','view_image','image-a'],
  ['response.output_item.done','functions.view_image','image-b'],
]) imageObserver.push(Buffer.from(event(type,{item:{type:'function_call',name,call_id:id,arguments:'PRIVATE_ARGUMENT'}})));
imageObserver.finish();
assert.deepEqual(requested,['image-a','image-b']);
console.log('native stream metrics: UTF8/CRLF packet splits, generated content, terminal outcomes, bounded parsing and numeric-only repetition counts passed');

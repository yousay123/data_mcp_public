import assert from 'node:assert/strict';
import { constants, mkdtempSync, mkdirSync, openSync, closeSync, writeFileSync, readFileSync,
  readdirSync, rmSync, chmodSync, symlinkSync, linkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { snapshotNativeOutputs } from '../src/result-agent/native-snapshot.js';

const root=mkdtempSync(join(tmpdir(),'batch-snapshot-'));
const body=join(root,'body'),output=join(root,'output'),outboundPath=join(root,'outbound');
for(const path of [body,output,outboundPath])mkdirSync(path);
const fd=path=>openSync(path,constants.O_RDONLY|constants.O_DIRECTORY);
const messageFd=fd(body),outputFd=fd(output),outboundFd=fd(outboundPath);
const count=join(root,'count'),python=join(root,'python-count');
writeFileSync(python,`#!/usr/bin/env python3\nimport sys\nwith open(${JSON.stringify(count)},'a') as f: f.write('1')\nexec(sys.argv[2])\n`);chmodSync(python,0o700);
const options={messageFd,outputFd,outboundFd,outboundPath,taskId:'55555555-5555-4555-8555-555555555555',python};
const run=extra=>snapshotNativeOutputs({...options,deadlineMs:Date.now()+5000,...extra});
const clean=()=>{for(const name of readdirSync(outboundPath))unlinkSync(join(outboundPath,name));};
try {
  writeFileSync(join(body,'reply.md'),'正文\n');
  writeFileSync(join(output,'attachment.bin'),Buffer.from([0,255,1,0]));
  const files=run();
  assert.equal(readFileSync(count,'utf8'),'1','body and attachments share one Python process');
  assert.equal(files.length,2);
  assert.equal(readFileSync(join(outboundPath,files.find(f=>f.kind==='message').target),'utf8'),'正文\n');
  assert.deepEqual(readFileSync(join(outboundPath,files.find(f=>f.kind==='attachment').target)),Buffer.from([0,255,1,0]));
  clean(); unlinkSync(join(body,'reply.md'));
  assert.equal(run().filter(f=>f.kind==='message').length,0,'reply.md remains optional');clean();
  writeFileSync(join(body,'reply.md'),'body staged before a later attachment failure');
  symlinkSync(join(body,'reply.md'),join(output,'unsafe'));
  assert.throws(()=>run(),/snapshot_failed/);
  assert.deepEqual(readdirSync(outboundPath),[],'a late batch failure removes the staged body too');
  unlinkSync(join(output,'unsafe'));unlinkSync(join(body,'reply.md'));
  symlinkSync(join(output,'attachment.bin'),join(body,'reply.md'));
  assert.throws(()=>run(),/snapshot_failed/);assert.deepEqual(readdirSync(outboundPath),[]);
  unlinkSync(join(body,'reply.md'));linkSync(join(output,'attachment.bin'),join(body,'reply.md'));
  assert.throws(()=>run(),/snapshot_failed/);assert.deepEqual(readdirSync(outboundPath),[]);
  unlinkSync(join(body,'reply.md'));writeFileSync(join(body,'reply.md'),Buffer.alloc(150001));
  assert.throws(()=>run(),/snapshot_failed/);assert.deepEqual(readdirSync(outboundPath),[]);
  console.log('batch snapshot: one process, exact bytes, optional body, symlink/hardlink/size rejection and atomic cleanup passed');
} finally {for(const n of [messageFd,outputFd,outboundFd])closeSync(n);rmSync(root,{recursive:true,force:true});}

import assert from 'node:assert/strict';
import {constants,mkdtempSync,mkdirSync,openSync,closeSync,writeFileSync,readFileSync,readdirSync,rmSync,chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {snapshotNativeOutputs} from '../src/result-agent/native-snapshot.js';
const root=mkdtempSync(join(tmpdir(),'native-snapshot-'));
const input=join(root,'input'),outboundPath=join(root,'outbound');mkdirSync(input);mkdirSync(outboundPath);
const outputFd=openSync(input,constants.O_RDONLY|constants.O_DIRECTORY),outboundFd=openSync(outboundPath,constants.O_RDONLY|constants.O_DIRECTORY);
const taskId='44444444-4444-4444-8444-444444444444',marker=join(root,'written.txt');
const wrapper=join(root,'python-fault');
writeFileSync(join(input,'data.txt'),Buffer.alloc(100000,'S'));
writeFileSync(wrapper,`#!/usr/bin/env python3\nimport os,sys,time\nreal_write=os.write\ndef delay(fd,data):\n n=real_write(fd,data)\n with open(${JSON.stringify(marker)},'w') as marker: marker.write(str(n))\n time.sleep(60)\n return n\nos.write=delay\nexec(sys.argv[2])\n`);chmodSync(wrapper,0o700);
try{
 assert.throws(()=>snapshotNativeOutputs({outputFd,outboundFd,outboundPath,taskId,deadlineMs:Date.now()+5000,python:wrapper}),/result_agent_timeout/);
 assert.equal(readFileSync(marker,'utf8'),'100000','the failure must occur after protected bytes were written');
 assert.deepEqual(readdirSync(outboundPath),[],'the parent owns cleanup even when the snapshot process is killed');
 const files=snapshotNativeOutputs({outputFd,outboundFd,outboundPath,taskId,deadlineMs:Date.now()+5000});
 assert.equal(files.length,1);assert.equal(readFileSync(join(outboundPath,files[0].target),'utf8'),'S'.repeat(100000));
 console.log('native snapshot timeout cleanup and exact bytes passed');
}finally{closeSync(outputFd);closeSync(outboundFd);rmSync(root,{recursive:true,force:true});}

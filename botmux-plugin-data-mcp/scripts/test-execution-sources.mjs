import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, openSync, closeSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createExecutionSources } from '../src/result-agent/execution-sources.js';
import { snapshotExecutionFiles } from '../src/result-agent/execution-files.js';
const root=mkdtempSync(join(tmpdir(),'execution-evidence-'));
const temporary=join(root,'tmp'),output=join(root,'outputs');mkdirSync(temporary);mkdirSync(output);
const a=openSync(temporary,'r'),b=openSync(output,'r'),c=openSync(root,'r');
const snapshot=(previous,writtenPaths)=>snapshotExecutionFiles({temporaryFd:a,rootFd:c,root,python:'python3',deadlineMs:Date.now()+10000},previous,writtenPaths);
try {
 const sources=createExecutionSources({snapshot});
 sources.complete('not-started',{success:true,output:'98765.43'});assert.equal(sources.read().outputs.length,0);
 sources.fileChange('write','start',['tmp/declaration.json']);writeFileSync(join(temporary,'declaration.json'),'{"unexecuted":87654.32}');sources.fileChange('write','complete',['tmp/declaration.json']);
 sources.start('ran');
 const actual=execFileSync('python3',['-c','from pathlib import Path\nfrom decimal import Decimal\nx=sum(Decimal(n*19+3)/100 for n in range(1,5))\nPath("tmp/result.csv").write_text("total\\n"+str(x))\nprint(x)'],{cwd:root,encoding:'utf8'});
 sources.complete('ran',{success:true,output:actual});
 writeFileSync(join(output,'self-report.txt'),'76543.98');
 assert.equal(sources.read().fileCount,0,'no scan before the full event log and process shutdown');
 sources.complete('ran',{success:true,output:'76543.21'});sources.finish();
 assert(sources.read().outputs.some(text=>text.includes('total')));assert(sources.read().outputs.includes(actual));
 assert(!sources.read().outputs.some(text=>text.includes('87654.32')||text.includes('76543.21')||text.includes('76543.98')));
 assert.equal(sources.read().fileCount,1);sources.finish();assert.equal(sources.read().fileCount,1);
 sources.start('late');sources.complete('late',{success:true,output:'65432.10'});assert(!sources.read().outputs.includes('65432.10'));
 const failed=createExecutionSources({snapshot});failed.start('A');failed.start('B');writeFileSync(join(temporary,'half.txt'),'54321.09');
 failed.complete('A',{success:true,output:'1.23'});failed.complete('B',{success:false,output:'54321.09'});failed.finish();
 assert(failed.read().outputs.includes('1.23'));assert(failed.read().outputs.includes('54321.09'));assert.equal(failed.read().fileCount,1);assert.equal(failed.read().incomplete,false);assert(failed.read().fileSkipReasons.includes('failed_command'));
 const failedOnly=createExecutionSources({snapshot});failedOnly.start('failed-only');writeFileSync(join(temporary,'failed-only.txt'),'43210.87');
 failedOnly.complete('failed-only',{success:false,output:'FAILED_STDOUT_CANARY'});failedOnly.finish();
 assert(failedOnly.read().outputs.includes('43210.87'));assert(!failedOnly.read().outputs.includes('FAILED_STDOUT_CANARY'));assert.equal(failedOnly.read().commandCount,0);
 for(const blocker of ['pending','editing','unknown']){
  const blocked=createExecutionSources({snapshot});blocked.start('done');writeFileSync(join(temporary,'blocked-'+blocker+'.txt'),'32109.76');blocked.complete('done',{success:true,output:'ok'});
  if(blocker==='pending')blocked.start('still-running');
  else if(blocker==='editing')blocked.fileChange('edit','start',['tmp/blocked-editing.txt']);
  else blocked.fileChange('unknown','complete',[]);
  blocked.finish();assert.equal(blocked.read().fileCount,0);assert(blocked.read().incomplete);
 }
 const safe=createExecutionSources({snapshot});writeFileSync(join(temporary,'script.py'),'print(43210.98)');
 const outside=join(root,'outside.txt');writeFileSync(outside,'SYNTHETIC_OUTSIDE_FILE');symlinkSync(outside,join(temporary,'escape.json'));
 safe.start('safe');safe.complete('safe',{success:true,output:'independent'});safe.finish();
 assert(!safe.read().outputs.some(text=>text.includes('43210.98')||text.includes('SYNTHETIC_OUTSIDE_FILE')));assert(safe.read().incomplete);
 const bounded=createExecutionSources({snapshot,maxBytes:4});bounded.start('x');writeFileSync(join(temporary,'budget.txt'),'12345');bounded.complete('x',{success:true,output:''});bounded.finish();
 assert.equal(bounded.read().fileCount,0,'file count excludes evidence discarded by capacity');assert(bounded.read().incomplete);assert(bounded.read().fileSkipReasons.includes('evidence_capacity'));
 const pending=createExecutionSources();pending.start('pending');pending.finish();assert(pending.read().incomplete);assert(pending.read().fileSkipReasons.includes('unfinished_command'));
 console.log('execution evidence: final frozen files, real Python stdout, direct-write exclusion, pairing, failures/unfinished, replay, symlinks and capacity accounting passed');
}finally{closeSync(a);closeSync(b);closeSync(c);rmSync(root,{recursive:true,force:true});}

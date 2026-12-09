import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, chmodSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { verifyQuantitativeCandidate, assertQuantitativeSeal } from '../src/result-agent/quantitative-verification.js';
import { ResultStore } from '../src/mcp/result-store.js';
import { quantitativeTestPython } from './quantitative-test-python.mjs';
assert.equal(process.env.BOTMUX_FENCED_RUN, '1');
const home = mkdtempSync(join(tmpdir(), 'private-rejected-definitions-'));
// Independent technical boundary and text-only canaries, not business records.
const definition = '{ "expression":{"op":"synthetic_unknown","factor":'+String(2n**61n+3n)+'}, "note":"SYNTH_DEF_ONLY" }';
const candidate = '{"schema_version":1,"markdown":"SYNTH_BODY_ONLY。无效值 {{fact:private_key}}。","facts":{"private_key":'+definition+'}}';
const envelope = { manifest: { columns: [{ name:'score', type:'Decimal(18,2)' }, { name:'note', type:'String' }] },
 rows: [{ score:'1.25', note:'SYNTH_ROW_ONLY' }] };
try {
 const taskId = randomUUID();
 const options = { candidate, envelope, source:Buffer.from(JSON.stringify(envelope)), files:[], outbound:home,
  taskId, python:quantitativeTestPython(), deadlineMs:Date.now()+30000, partial:true };
 const baseline = await verifyQuantitativeCandidate(options);
 const result = await verifyQuantitativeCandidate({...options, pluginHome:home});
 assert.equal(result.markdown, baseline.markdown);assert.deepEqual(result.audit, baseline.audit);assertQuantitativeSeal(result);
 const folder = join(home,'active-results-v1','numeric-rejections');
 const until=Date.now()+3000;
 while(!existsSync(join(folder,taskId+'.json'))&&Date.now()<until)await new Promise(resolve=>setTimeout(resolve,10));
 assert.deepEqual(readdirSync(folder).filter(name=>name.endsWith('.json')), [taskId+'.json']);
 const saved = readFileSync(join(folder,taskId+'.json'),'utf8');
 assert(saved.includes(definition),'the kernel must capture the original JSON slice, without JS rounding');
 assert(!saved.includes('SYNTH_BODY_ONLY'));assert(!saved.includes('SYNTH_ROW_ONLY'));
 const store = new ResultStore({pluginHome:home,secret:'S'.repeat(32)});
 // Even accidental diagnostic propagation must be removed at audit ingress.
 const detail={...result.audit,rejectedDefinitions:JSON.parse(saved)};
 store.audit({appId:'cli_synthetic',unionId:'on_synthetic',sessionId:'synthetic'},randomUUID(),'',null,'result_agent_succeeded',Date.now(),detail);
 const audit = readFileSync(store.auditPath,'utf8');
 for(const text of ['SYNTH_DEF_ONLY','SYNTH_BODY_ONLY','SYNTH_ROW_ONLY','private_key',home,definition]) {
  assert(!audit.includes(text),'private definitions must never enter the persisted audit');
 }
 assert(!JSON.stringify(result).includes('SYNTH_DEF_ONLY'));assert(!JSON.stringify(result).includes(home));assert.equal(result.files.length,0);
 chmodSync(home,0o777);
 const blocked = await verifyQuantitativeCandidate({...options,pluginHome:home});
 assert.equal(blocked.markdown,baseline.markdown);assert.deepEqual(blocked.audit,baseline.audit);assertQuantitativeSeal(blocked);
 chmodSync(home,0o700);
 // Real Python/kernel/writer with slow fsync. The result's original deadline
 // must remain independent from diagnostic I/O, without mocking verification.
 const executable=execFileSync(quantitativeTestPython(),['-c','import sys;print(sys.executable)'],{encoding:'utf8'}).trim();
 const wrapper=join(home,'slow-python'),marker=join(home,'slow-fsync-started');
 writeFileSync(wrapper,'#!'+executable+'\n'+[
  'import os, runpy, sys, time',
  'from pathlib import Path',
  'original = os.fsync',
  'def slow(fd):',
  '    Path('+JSON.stringify(marker)+').write_text("started")',
  '    time.sleep(5)',
  '    return original(fd)',
  'os.fsync = slow',
  'script = sys.argv[-1]',
  'sys.path.insert(0, str(Path(script).parent))',
  'sys.argv = [script]',
  'runpy.run_path(script, run_name="__main__")',
 ].join('\n')+'\n',{mode:0o700});
 const slow=await verifyQuantitativeCandidate({...options,pluginHome:home,taskId:randomUUID(),python:wrapper,deadlineMs:Date.now()+2000});
 assert.equal(slow.markdown,baseline.markdown);assertQuantitativeSeal(slow);
 const markerDeadline=Date.now()+2000;
 while(!existsSync(marker)&&Date.now()<markerDeadline)await new Promise(resolve=>setTimeout(resolve,10));
 assert(existsSync(marker),'fault must reach the actual diagnostic writer');
 console.log('private rejected definitions: exact local capture, unchanged delivery/seal, audit isolation and unsafe-path failure passed');
} finally { chmodSync(home,0o700);rmSync(home,{recursive:true,force:true}); }

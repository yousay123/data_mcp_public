import assert from 'node:assert/strict';
import {mkdtempSync,cpSync,readFileSync,writeFileSync,rmSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
if(process.env.BOTMUX_FENCED_RUN!=='1')throw new Error('fenced_runtime_required');
const home=mkdtempSync(join(tmpdir(),'authority-mutations-'));
const variants=[
 ['cancelled approval stays denied','resource-operation-scope.js',"pending.requiresApproval || pending.root ? 'denied' : 'active'","pending.root ? 'denied' : 'active'"],
 ['cross-turn replay denied','registered-resource-authority.js','if (request && value.receipts?.some','if (false && request && value.receipts?.some'],
 ['unknown lineage blocks','registered-resource-authority.js',"if (name !== isolatedParentName && (value.state === 'transferred' || value.pending || value.state === 'unknown'))",'if (false)'],
 ['original operation checks resumed history','resource-operation-scope.js','else if (record.resourceId) assertResourceHistory','else if (false) assertResourceHistory'],
 ['approval URL hides private suffix and query','registered-resource-authority.js',"const url = record.origin + rule.collection + (record.resourceId ? '/'+record.resourceId : '');",'const url = request.url.href;'],
 ['physical namespace excludes overlap','resource-audit-budget.js','if (core.namespace === value.namespace)','if (false)'],
 ['parent checkpoint remains immutable','registered-resource-checkpoint.js','if (!readPrivateFile(root,selected.name,1024*1024).equals(selected.bytes))','if (false)'],
];
try{
 for(const [name,file,before,after] of variants){
  const dir=join(home,String(variants.findIndex(v=>v[0]===name)));mkdirSync(dir);
  cpSync(resolve('src'),join(dir,'src'),{recursive:true});mkdirSync(join(dir,'scripts'));
  cpSync(resolve('scripts/test-registered-resource-authority.mjs'),join(dir,'scripts/test.mjs'));
  writeFileSync(join(dir,'package.json'),'{"type":"module"}');
  const path=join(dir,'src/mcp',file),source=readFileSync(path,'utf8');assert.ok(source.includes(before),name+' mutation seam');writeFileSync(path,source.replace(before,after));
  const child=spawnSync(process.execPath,['scripts/test.mjs'],{cwd:dir,env:process.env,encoding:'utf8',timeout:30000});
  assert.equal(child.error,undefined);assert.notEqual(child.status,0,name+' survived');
  assert.match(child.stderr,/AssertionError/,name+' must fail a behavioral assertion');
  console.log('killed: '+name);
 }
}finally{rmSync(home,{recursive:true,force:true})}

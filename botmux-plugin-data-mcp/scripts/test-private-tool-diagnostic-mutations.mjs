import assert from 'node:assert/strict';import{mkdtempSync,mkdirSync,cpSync,readFileSync,writeFileSync,rmSync}from'node:fs';import{tmpdir}from'node:os';import{join,resolve}from'node:path';import{spawnSync}from'node:child_process';
assert.equal(process.env.BOTMUX_FENCED_RUN,'1');const root=mkdtempSync(join(tmpdir(),'diagnostic-mutations-'));
const mutations=[
 ['fixed-code allowlist','private-tool-diagnostic.js',"const safeCode = value => codes.has(value) ? value : 'unknown';",'const safeCode = value => value;'],
 ['filtered output is untrusted','private-tool-diagnostic.js','if (!outputFiltered) for','if (true) for'],
 ['guard failure reaches diagnostic','private-lark-executor.js','diagnostic:input.diagnostic','diagnostic:undefined'],
 ['scope catalogue validation','lark-diagnostic-fields.js','scopeNames.has(v)','true'],
 ['current contract parameter keys','lark-diagnostic-fields.js','context.allowedParameters?.has','(()=>true)'],
 ['verified host contract','lark-diagnostic-fields.js','const verified=invocation.diagnosticContract?.verified===true;','const verified=true;'],
 ['first failure is retained','private-tool-diagnostic.js','first??=safe','first=safe'],
 ['reentry keeps both attempts','private-tool-diagnostic.js',"callKey+'-'+attemptId+'.diagnostic'","callKey+'.diagnostic'"],
];
try{for(const [index,[name,file,before,after]]of mutations.entries()){const dir=join(root,String(index));mkdirSync(dir);cpSync(resolve('src'),join(dir,'src'),{recursive:true});mkdirSync(join(dir,'scripts'));cpSync(resolve('scripts/test-private-tool-diagnostic.mjs'),join(dir,'scripts/test.mjs'));writeFileSync(join(dir,'package.json'),'{"type":"module"}');const path=join(dir,'src/mcp',file),source=readFileSync(path,'utf8');assert(source.includes(before));writeFileSync(path,source.replaceAll(before,after));const result=spawnSync(process.execPath,['scripts/test.mjs'],{cwd:dir,env:process.env,encoding:'utf8',timeout:30000});assert.equal(result.error,undefined);assert.notEqual(result.status,0,name+' survived');assert.match(result.stderr,/AssertionError/);console.log('killed: '+name)}}finally{rmSync(root,{recursive:true,force:true})}

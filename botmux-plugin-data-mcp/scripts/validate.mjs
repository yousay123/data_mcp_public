import assert from 'node:assert/strict';
import {existsSync,lstatSync,readFileSync,readdirSync} from 'node:fs';
import {join,dirname} from 'node:path';import {fileURLToPath} from 'node:url';
import {resultWorkerEnvironment} from '../src/mcp/result-agent-client.js';
const root=dirname(dirname(fileURLToPath(import.meta.url))),dist=join(root,'dist');
const pkg=JSON.parse(readFileSync(join(root,'package.json')));
assert.equal(pkg.botmux.id,'data-mcp');assert.equal(pkg.botmux.schemaVersion,1);
function regularTree(p){const s=lstatSync(p);assert(!s.isSymbolicLink(),'build outputs must not contain symlinks');if(s.isDirectory())for(const n of readdirSync(p))regularTree(join(p,n));}
regularTree(dist);
for(const p of ['mcp/index.json','mcp/server.js','result-agent/worker.js','private-tools/user-credential.js','cli/index.js','cli/commands.json','skills/data-mcp/SKILL.md'])assert(existsSync(join(dist,p)),p);
const mcp=JSON.parse(readFileSync(join(dist,'mcp/index.json')));assert.equal(mcp.transport,'stdio');assert.deepEqual(mcp.command,['node','./mcp/server.js']);assert(Number.isSafeInteger(mcp.toolTimeoutMs)&&mcp.toolTimeoutMs>0);
const sample={PATH:'/synthetic/bin',HOME:'/synthetic/private-home',DATA_MCP_RESULT_MODEL_API_KEY:'SYNTHETIC_SECRET',BOTMUX_OWNER_OPEN_ID:'ou_synthetic',BOTMUX_TMUX_FENCE_LOG:'/synthetic/fence.log',UNRELATED:'SYNTHETIC_OTHER'};
const ordinary=resultWorkerEnvironment(sample);assert.equal(ordinary.PATH,sample.PATH);for(const k of ['HOME','DATA_MCP_RESULT_MODEL_API_KEY','BOTMUX_OWNER_OPEN_ID','BOTMUX_TMUX_FENCE_LOG','UNRELATED'])assert(!Object.hasOwn(ordinary,k));
const fenced=resultWorkerEnvironment({...sample,BOTMUX_FENCED_RUN:'1'});assert.equal(fenced.BOTMUX_TMUX_FENCE_LOG,sample.BOTMUX_TMUX_FENCE_LOG);assert.equal(fenced.BOTMUX_FENCED_RUN,'1');for(const k of ['HOME','DATA_MCP_RESULT_MODEL_API_KEY','BOTMUX_OWNER_OPEN_ID','UNRELATED'])assert(!Object.hasOwn(fenced,k));
console.log('plugin manifest, separate worker entry, artifact tree and behavioral environment boundary passed');

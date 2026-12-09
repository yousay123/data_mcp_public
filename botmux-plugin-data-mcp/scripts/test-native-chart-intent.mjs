import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runNativeResultTask, UNREQUESTED_CHART_INSTRUCTION, SOURCE_UNIT_INSTRUCTION } from '../src/result-agent/native-cli.js';

// Exercise the real CLI task-input boundary with independent synthetic text.
// This proves instruction delivery, not whether a real model follows it.
const root = mkdtempSync(join(tmpdir(), 'native-chart-intent-'));
const cli = join(root, 'synthetic-cli');
writeFileSync(cli, `#!/usr/bin/env node
const readline = require('node:readline');
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
readline.createInterface({input:process.stdin}).on('line', line => {
 const p = JSON.parse(line);
 if(p.id!==undefined)send({id:p.id,result:p.method==='thread/start'?{thread:{id:'synthetic-thread'}}:p.method==='turn/start'?{turn:{id:'synthetic-turn'}}:{}});
 if(p.method==='turn/start'){
  send({method:'item/completed',params:{item:{type:'agentMessage',text:p.params.input[0].text}}});
  send({method:'turn/completed',params:{turn:{status:'completed'}}});
 }
});`, { mode: 0o700 });
try {
  for (const outputs of [['analysis'], ['analysis', 'chart']]) {
    for (const question of ['Summarize the synthetic result.', 'Draw a chart of the synthetic result.']) {
      const result = await runNativeResultTask({ pluginHome: join(root, 'plugin'), taskId: randomUUID(),
        config: { endpoint: new URL('http://127.0.0.1:1'), model: 'synthetic', deadlineMs: Date.now() + 10000 },
        envelope: { manifest: { row_count: 0, columns: [] }, rows: [] }, question, outputs,
        runtimeConfig: { value: key => key === 'DATA_MCP_RESULT_CLI_BIN' ? cli : undefined },
        validateNarrative() {} });
      assert.equal(result.markdown.includes(UNREQUESTED_CHART_INSTRUCTION), !outputs.includes('chart'),
        'conditional chart guidance must depend on the requested chart category');
      assert(result.markdown.includes(`User request: ${question}`), 'original chart requests must remain available to the model');
      assert(result.markdown.includes(SOURCE_UNIT_INSTRUCTION), 'the actual CLI task must carry source-unit guidance regardless of requested chart outputs');
      assert.equal(result.files.length, 0);
    }
  }
  console.log('chart task instructions: absent chart category adds conditional guidance, explicit chart category unchanged; original request retained');
} finally { rmSync(root, { recursive: true, force: true }); }

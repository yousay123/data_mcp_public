import { spawnSync } from 'node:child_process';
if (process.env.BOTMUX_FENCED_RUN !== '1') throw new Error('fenced_runtime_required');
const scripts = [
  'test-external-readonly-recovery', 'test-resource-operation-scope', 'test-resource-audit-budget',
  'test-registered-resource-inspection', 'test-registered-resource-authority',
  'test-private-tool-diagnostic',
  'test-external-tool-policy', 'test-external-tool-policy-review',
  'test-private-lark-tools', 'test-private-lark-review', 'test-private-lark-delta-review',
  'test-private-lark-channel', 'test-private-lark-transport-review', 'test-private-lark-scratch-review',
  'test-private-botmux-user', 'test-private-botmux-user-review', 'test-private-botmux-user-ipc-review',
  'test-protected-host-tools', 'test-model-modes',
];
for (const script of scripts) {
  const child = spawnSync(process.execPath, [`scripts/${script}.mjs`], { env: process.env, encoding: 'utf8', timeout: 120000 });
  if (child.status !== 0 || child.error) {
    process.stderr.write(child.stdout || ''); process.stderr.write(child.stderr || '');
    throw new Error(`${script}_failed`);
  }
  console.log(`${script}: passed`);
}
console.log(`${scripts.length} component suites passed; no model/business/API execution`);

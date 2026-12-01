// Trusted transport supervisor, not a model tool. It receives only a prepared
// launch on stdin and the CLI-only environment, never platform credentials.
export const PRIVATE_LARK_GUARDIAN = `
const {spawn} = require('node:child_process');
const expected = Number(process.argv[1]), deadline = Number(process.argv[2]);
let child, ended = false, bytes = '', timer;
const alive = () => process.ppid === expected && Date.now() < deadline;
function finish(code) {
  if (ended) return;
  ended = true; clearInterval(timer);
  if (child?.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
  process.exit(code);
}
timer = setInterval(() => { if (!alive()) finish(77); }, 25);
process.on('SIGTERM', () => finish(77)); process.on('SIGINT', () => finish(77));
process.stdin.setEncoding('utf8');
process.stdin.on('data', text => { bytes += text; if (Buffer.byteLength(bytes) > 8*1024*1024) finish(77); });
process.stdin.on('error', () => finish(77));
process.stdin.on('end', () => {
  if (!alive()) return finish(77);
  try {
    const launch = JSON.parse(bytes); bytes = '';
    child = spawn(launch.binary, launch.args, {cwd:process.cwd(), env:process.env, detached:true, stdio:['ignore','inherit','inherit',...(launch.controlFd === true ? [3] : [])]});
    child.on('error', () => finish(77));
    child.on('close', code => finish(Number.isInteger(code) ? code : 77));
  } catch { finish(77); }
});
`;

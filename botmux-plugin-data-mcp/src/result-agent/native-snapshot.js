import { execFileSync } from 'node:child_process';
import {fstatSync,lstatSync,readdirSync,unlinkSync} from 'node:fs';
import {join,basename} from 'node:path';

// Python's standard-library dir_fd operations map to openat on both supported
// platforms. Node has no public openat API; /dev/fd/N/child is not portable on
// macOS. The two inherited directory descriptors fix the authority boundary.
const PROGRAM = `
import os,sys,json,stat,uuid
p=json.load(sys.stdin)
created=[]
try:
 groups=[{'fd':3,'fileNames':p.get('fileNames'),'optional':p.get('optional'),'maxFileBytes':p['maxFileBytes'],'kind':'attachment'}]
 if p.get('includeMessage'):
  groups.insert(0,{'fd':5,'fileNames':['reply.md'],'optional':True,'maxFileBytes':p['messageMaxFileBytes'],'kind':'message'})
 files=[]
 for group in groups:
  names=group['fileNames'] if group['fileNames'] is not None else os.listdir(group['fd'])
  if len(names)>6: raise ValueError('file_limit')
  total=0
  for name in names:
   if not name or len(name)>180 or '/' in name or name in ('.','..'): raise ValueError('name')
   try: source=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=group['fd'])
   except FileNotFoundError:
    if group['optional']: continue
    raise
   try:
    s=os.fstat(source)
    if not stat.S_ISREG(s.st_mode) or s.st_nlink!=1 or s.st_uid!=os.getuid() or s.st_size>group['maxFileBytes']: raise ValueError('source')
    data=b''
    while len(data)<=s.st_size:
     b=os.read(source,min(65536,s.st_size+1-len(data)))
     if not b: break
     data+=b
    after=os.fstat(source)
    if len(data)!=s.st_size or (s.st_dev,s.st_ino,s.st_size,s.st_mtime_ns,s.st_ctime_ns,s.st_nlink)!=(after.st_dev,after.st_ino,after.st_size,after.st_mtime_ns,after.st_ctime_ns,after.st_nlink): raise ValueError('changed')
   finally: os.close(source)
   total+=len(data)
   if total>16777216: raise ValueError('total')
   target='result-agent-'+p['taskId']+'-'+str(uuid.uuid4())+'-'+name
   partial=target+'.partial';created.append(partial)
   fd=os.open(partial,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=4)
   try:
    view=memoryview(data)
    while view:
     n=os.write(fd,view)
     if n<=0: raise ValueError('write')
     view=view[n:]
   finally: os.close(fd)
   os.rename(partial,target,src_dir_fd=4,dst_dir_fd=4)
   created.remove(partial);created.append(target)
   files.append({'name':name,'target':target,'size':len(data),'kind':group['kind']})
 print(json.dumps({'files':files}))
except BaseException:
 for name in created:
  try: os.unlink(name,dir_fd=4)
  except OSError: pass
 sys.exit(1)
`;

export function cleanupNativeSnapshotFiles({outboundPath,outboundFd,taskId,partialOnly=false}){
  if(!/^[a-f0-9-]{36}$/.test(taskId||''))throw new Error('result_agent_cli_invalid_task');
  const current=lstatSync(outboundPath),opened=fstatSync(outboundFd);
  if(!current.isDirectory()||current.isSymbolicLink()||current.dev!==opened.dev||current.ino!==opened.ino)throw new Error('result_agent_cli_snapshot_cleanup_failed');
  const prefix=`result-agent-${taskId}-`;
  for(const name of readdirSync(outboundPath))if(name.startsWith(prefix)&&(!partialOnly||name.endsWith('.partial')))unlinkSync(join(outboundPath,name));
}

export function snapshotNativeOutputs({ outputFd, outboundFd, outboundPath, taskId, deadlineMs, python = 'python3', fileNames, optional = false, maxFileBytes = 8388608, messageFd, messageMaxFileBytes = 150000 }) {
  if(!/^[a-f0-9-]{36}$/.test(taskId||''))throw new Error('result_agent_cli_invalid_task');
  if(typeof optional!=='boolean'||!Number.isSafeInteger(maxFileBytes)||maxFileBytes<1||maxFileBytes>8388608
    || fileNames!==undefined&&(!Array.isArray(fileNames)||!fileNames.length||fileNames.length>6||fileNames.some(name=>typeof name!=='string'||!name||basename(name)!==name||name==='.'||name==='..'||name.length>180))
    || optional&&fileNames===undefined
    || messageFd!==undefined&&(!Number.isSafeInteger(messageFd)||messageFd<0||!Number.isSafeInteger(messageMaxFileBytes)||messageMaxFileBytes<1||messageMaxFileBytes>8388608))throw new Error('result_agent_cli_snapshot_failed');
  if (Date.now() >= deadlineMs) throw new Error('result_agent_timeout');
  let value;
  try {
    value = JSON.parse(execFileSync(python, ['-c', PROGRAM], {
      input: JSON.stringify({ taskId, fileNames, optional, maxFileBytes, includeMessage:messageFd!==undefined, messageMaxFileBytes }), encoding: 'utf8', maxBuffer: 64 * 1024,
      timeout: Math.max(1, deadlineMs - Date.now()), killSignal: 'SIGKILL',
      stdio: ['pipe', 'pipe', 'pipe', outputFd, outboundFd, ...(messageFd===undefined?[]:[messageFd])],
      env: { PATH: process.env.PATH || '/usr/bin:/bin' },
    }));
  } catch {
    cleanupNativeSnapshotFiles({outboundPath,outboundFd,taskId});
    throw new Error(Date.now() >= deadlineMs ? 'result_agent_timeout' : 'result_agent_cli_snapshot_failed');
  }
  if (!Array.isArray(value.files)||value.files.length>(messageFd===undefined?6:7)
    ||value.files.filter(file=>file.kind==='message').length>(messageFd===undefined?0:1)
    ||value.files.filter(file=>file.kind==='attachment').length>6
    ||value.files.some(file=>!['message','attachment'].includes(file.kind)||file.kind==='message'&&file.name!=='reply.md'||typeof file.name!=='string'||basename(file.name)!==file.name||typeof file.target!=='string'||basename(file.target)!==file.target||!file.target.startsWith(`result-agent-${taskId}-`)||!Number.isSafeInteger(file.size)||file.size<0||file.size>(file.kind==='message'?messageMaxFileBytes:maxFileBytes))) {
    cleanupNativeSnapshotFiles({outboundPath,outboundFd,taskId});throw new Error('result_agent_cli_snapshot_failed');
  }
  return messageFd===undefined?value.files.map(({kind,...file})=>file):value.files;
}

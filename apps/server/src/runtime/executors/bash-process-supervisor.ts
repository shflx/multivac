import { PROCESS_TREE_TRACKER } from './process-tree-tracker.js';
/** 私有 bash 监护器：核对本次根、组和可靠观察到的后代；采样间主动脱组且未观察到的进程不保证回收。 */
export const BASH_PROCESS_SUPERVISOR = String.raw`
const fs = require('node:fs');
const {spawn, execFileSync} = require('node:child_process');
const readline = require('node:readline');
const input = readline.createInterface({input:process.stdin});
${PROCESS_TREE_TRACKER}
let child, tree, config, timer, poll, killTimer, rootExited=false, commandFinished=false, code=null, stopping=false, finished=false, timedOut=false, bytes=0, overflow=false, killRequested=false, anchorReleased=false;
let outputClosed=false;
// 宿主退出会关闭协议管道；监护器仍须完成进程树清理并写入停止凭据。
process.stdout.on('error',error=>{if(error.code==='EPIPE'){outputClosed=true;stop();}else throw error;});
const send = value => { if(!outputClosed) process.stdout.write(JSON.stringify(value)+'\n'); };
function observeTree() {
  if (!tree) return;
  const sample=tree.observe();
  const {members,pending}=sample;
  // 组内保留本次启动的根作为归属锚点，直到命令及所有后代退出；不靠已消失的根 PID 认领组。
  if(commandFinished && !anchorReleased && !pending && members.length===1 && members[0].pid===child.pid) {
    anchorReleased=true;child.stdio[3].end('\n');
  }
  return sample;
}
function signalGroup(signal) {
  try { tree?.signal(signal); } catch { /* 核对失败不按未知 PID 发信号；保留停止核对。 */ }
}
function stop() {
  stopping=true;
  signalGroup('SIGTERM');
  killTimer ??= setTimeout(()=>{killRequested=true;signalGroup('SIGKILL');},config?.graceMillis ?? 1000);
}
function finish(spawnError=false) {
  if(finished) return;
  finished=true;
  clearInterval(poll); clearTimeout(timer); clearTimeout(killTimer);
  const receipt={version:1,backend:process.platform,token:config.token,pid:child?.pid ?? null,code,stopping,spawnError,timedOut,timeoutMillis:config.timeoutMillis,groupStopped:true,treeStopped:true,tracked:tree?.identities() ?? [],bytes,overflow,endedAt:new Date().toISOString()};
  fs.writeFileSync(config.receipt+'.pending',JSON.stringify(receipt),{mode:0o600,flag:'wx',flush:true});
  fs.renameSync(config.receipt+'.pending',config.receipt);
  if(outputClosed) process.exit(0);
  else process.stdout.write(JSON.stringify({done:true})+'\n',()=>process.exit(0));
}
input.once('line',line=>{
  config=JSON.parse(line);
  fs.writeFileSync(config.log,'',{mode:0o600,flag:'wx'});
  // 根 bash 等待私有管道放行后才退出。原命令不继承握手 fd，stdin 仍为 /dev/null。
  const command='/bin/bash --noprofile --norc -c "$1" 3<&- 4>&-; multivac_command_status=$?; printf "%s\\n" "$multivac_command_status" >&4; IFS= read -r -u 3; exit "$multivac_command_status"';
  try {
    child=spawn('/bin/bash',['--noprofile','--norc','-c',command,'multivac-bash',config.command],{
      cwd:config.directory,env:config.env,detached:true,stdio:['ignore','pipe','pipe','pipe','pipe']
    });
  } catch (error) {
    // 仅参数校验或系统启动调用失败能确认未启动；管道初始化等未知异常仍需核对。
    if(error.code!=='ERR_INVALID_ARG_VALUE' && error.syscall!=='spawn') throw error;
    return finish(true);
  }
  child.stdio[3]?.on('error',()=>{});
  let commandResult='';
  child.stdio[4]?.on('data',chunk=>{
    commandResult+=chunk.toString();
    if(!commandFinished && /^\d+\n$/.test(commandResult)) {
      commandFinished=true;code=Number(commandResult);send({rootExited:true,code});
      try{observeTree();}catch{}
    }
  });
  child.once('spawn',()=>{tree=processTree(child.pid,()=>rootExited);try{observeTree();}catch{}send({pid:child.pid});if(stopping) stop();});
  child.once('error',()=>finish(true));
  child.once('exit',exitCode=>{rootExited=true;if(!commandFinished){code=exitCode;send({rootExited:true,code});}});
  const output=chunk=>{
    bytes+=chunk.length;
    if(config.maxBytes !== null && bytes>config.maxBytes) { overflow=true;stop(); }
    fs.appendFileSync(config.log,chunk);
    if(fs.statSync(config.log).size>2*1024*1024) {
      const data=fs.readFileSync(config.log).subarray(-1024*1024);
      const first=data.indexOf(10);
      fs.writeFileSync(config.log,first<0?data:data.subarray(first+1));
    }
    send({output:chunk.toString('base64')});
  };
  child.stdout.on('data',output);child.stderr.on('data',output);
  poll=setInterval(()=>{
    try {
      const sample=observeTree();
      if(rootExited && sample && !sample.pending && sample.members.length===0) finish();
      else if(killRequested) signalGroup('SIGKILL');
    } catch { /* 核对失败时继续保留监护器与停止入口。 */ }
  },50);
  if(config.timeoutMillis) timer=setTimeout(()=>{timedOut=true;send({timedOut:true});stop();},config.timeoutMillis);
  input.on('line',stop);
  if(stopping) stop();
});
input.on('close',stop);
process.on('SIGTERM',stop);process.on('SIGINT',stop);
`;

/**
 * 私有监护脚本共用的进程归属核对。只接管自己创建的组与观察到的后代；
 * 每次发送信号复核启动身份，不操作仅凭旧 PID 推断的进程。
 * 在两次采样之间主动脱组且父进程已退出的后代可能未被观察到。
 */
export const PROCESS_TREE_TRACKER = String.raw`
function processTree(root, rootExited = () => false) {
  const known = new Map();
  function snapshot(denied) {
    if (process.platform === 'linux') {
      const proc = require('node:fs'), rows = [];
      for (const id of proc.readdirSync('/proc')) {
        if (!/^\d+$/.test(id)) continue;
        try {
          // comm 能含空格、换行和右括号。最后一个右括号之后才是状态和数值字段。
          const stat = proc.readFileSync('/proc/' + id + '/stat', 'utf8');
          const parts = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
          if (!/^\d+$/.test(parts[19])) throw Error('无法核对进程启动时钟');
          rows.push({pid:Number(id),ppid:Number(parts[1]),group:Number(parts[2]),zombie:/^[ZX]$/.test(parts[0]),identity:parts[19]});
        } catch (error) {
          if (error.code === 'EACCES' || error.code === 'EPERM') denied.add(Number(id));
          else if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
        }
      }
      return rows;
    }
    return execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,pgid=,stat=,lstart='], {encoding:'utf8',timeout:1000,env:{PATH:'/usr/bin:/bin',LC_ALL:'C',LANG:'C',TZ:'UTC'}})
      .trim().split('\n').map(line => line.trim().split(/\s+/)).filter(p => p.length >= 9)
      .map(p => ({pid:Number(p[0]),ppid:Number(p[1]),group:Number(p[2]),zombie:p[3].startsWith('Z'),identity:p.slice(4).join(' ')}));
  }
  function observe() {
    const denied = new Set();
    const all = snapshot(denied);
    const canClaimRoot = !rootExited() && !known.has(root);
    const parents = new Map(all.map(p => [p.pid,p]));
    const groupOwned = all.some(p => p.group === root && !p.zombie && (known.get(p.pid)?.identity === p.identity || p.pid === root && canClaimRoot));
    let added = true;
    while (added) {
      added = false;
      for (const p of all) {
        if (p.zombie || known.has(p.pid)) continue;
        const parent = parents.get(p.ppid);
        const descendant = parent && known.get(parent.pid)?.identity === parent.identity;
        if (p.pid === root ? canClaimRoot : (groupOwned && p.group === root || descendant)) {
          known.set(p.pid, p); added = true;
        }
      }
    }
    const members = all.filter(p => !p.zombie && known.get(p.pid)?.identity === p.identity);
    // 脱组后代也可能暂时不可读。保留身份等待复核，不把旧记录放入可发送信号的集合。
    let pending = [...denied].some(pid => pid === root || known.has(pid));
    const leader = parents.get(root);
    const rootReused = rootExited() && leader && known.get(root)?.identity !== leader.identity;
    if (process.platform === 'linux' && !members.length && !pending && !rootReused) {
      // 锚点消失后不能认领陌生组员，也不能凭残缺采样签发停止凭据。
      pending = all.some(p => !p.zombie && p.group === root);
      if (!pending && denied.size) {
        // 信号 0 只探测组是否存在，不投递信号；权限不足同样不能证明组已空。
        try { process.kill(-root, 0); pending = true; }
        catch (error) { if (error.code !== 'ESRCH') pending = true; }
      }
    }
    return { members, pending };
  }
  return {
    observe,
    signal(signal) {
      // 直接逐个作用于已复核身份的进程，避免根退出后按复用的组号发送信号。
      for (const p of observe().members.reverse()) {
        try { process.kill(p.pid, signal); } catch(e) { if (e.code !== 'ESRCH') throw e; }
      }
    },
    identities: () => [...known.values()].map(p => ({pid:p.pid,group:p.group,identity:p.identity})),
  };
}
`;

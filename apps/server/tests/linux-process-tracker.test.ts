import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { PROCESS_TREE_TRACKER } from '../src/runtime/executors/process-tree-tracker.js';

function fixture() {
  const rows = new Map<number, string>();
  const denied = new Set<number>([1]);
  const signals: number[] = [];
  let groupExists = false, exited = false;
  function put(pid: number, parent: number, group: number, start: number) {
    rows.set(pid, `${pid} (a ) b) S ${parent} ${group} ${'0 '.repeat(16)}${start} 0`);
  }
  put(1, 0, 1, 1);
  put(123, 12, 123, 99);
  const proc = {
    readdirSync: () => Array.from(rows.keys(), String),
    readFileSync(path: string) {
      const pid = Number(path.split('/')[2]);
      if (denied.has(pid)) throw Object.assign(Error(), { code: 'EACCES' });
      return rows.get(pid);
    },
  };
  const tree = runInNewContext(PROCESS_TREE_TRACKER + ';processTree(123, rootExited)', {
    require: () => proc,
    rootExited: () => exited,
    process: {
      platform: 'linux',
      kill(pid: number, signal: string | number) {
        if (signal !== 0) return signals.push(pid);
        assert.equal(pid, -123);
        if (!groupExists) throw Object.assign(Error(), { code: 'ESRCH' });
      },
    },
  }) as {
    observe(): { members: { pid: number }[]; pending: boolean };
    signal(signal: string): void;
  };
  return {
    tree, signals, denied, put,
    exitRoot() { exited = true; rows.delete(123); },
    setGroupExists(value: boolean) { groupExists = value; } };
}

test('Linux 无关 stat 拒绝读取不阻塞根放行、信号和停止核对', () => {
  const { tree, signals, exitRoot } = fixture();
  const sample = tree.observe();
  assert.equal(sample.pending, false);
  assert.deepEqual(Array.from(sample.members, p => p.pid), [123]);
  tree.signal('SIGTERM');
  assert.deepEqual(signals, [123]);
  exitRoot();
  assert.equal(tree.observe().members.length, 0);
  assert.equal(tree.observe().pending, false);
});

test('Linux 脱组后代不可读时仅终止可核对成员，恢复后继续核对且不向复用 PID 发信号', () => {
  const { tree, put, signals, denied, exitRoot } = fixture();
  put(456, 123, 456, 100);
  tree.observe();
  denied.add(456);
  tree.signal('SIGTERM');
  assert.deepEqual(signals, [123]);
  exitRoot();
  assert.equal(tree.observe().pending, true);
  denied.delete(456);
  tree.signal('SIGKILL');
  assert.deepEqual(signals, [123, 456]);
  put(456, 1, 456, 101);
  tree.signal('SIGKILL');
  assert.deepEqual(signals, [123, 456]);
  assert.equal(tree.observe().pending, false);
  assert.equal(tree.observe().members.length, 0);
});

test('Linux 首次采样根不可读时等待恢复，根退出后未识别的组成员不构成停止证明', () => {
  const { tree, denied, signals, exitRoot, setGroupExists } = fixture();
  denied.add(123);
  assert.equal(tree.observe().pending, true);
  tree.signal('SIGTERM');
  assert.deepEqual(signals, []);
  denied.delete(123);
  tree.signal('SIGTERM');
  assert.deepEqual(signals, [123]);
  exitRoot();
  setGroupExists(true);
  assert.equal(tree.observe().pending, true);
  tree.signal('SIGKILL');
  assert.deepEqual(signals, [123]);
  setGroupExists(false);
  assert.equal(tree.observe().pending, false);
});

test('Linux 首次核对前根已退出，不认领复用的同号组长', () => {
  const { tree, signals, exitRoot, put } = fixture();
  exitRoot();
  put(123, 1, 123, 200);
  tree.signal('SIGTERM');
  assert.deepEqual(signals, []);
  assert.equal(tree.observe().members.length, 0);
  assert.equal(tree.observe().pending, false);
});

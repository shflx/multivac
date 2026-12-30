import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { WindowsPtyAgent } = require('node-pty/lib/windowsPtyAgent');

// 只执行 node-pty 的退出收尾，不创建系统终端。PID 与伪控制台编号故意不同。
function fixture() {
  const events = [];
  const agent = Object.assign(Object.create(WindowsPtyAgent.prototype), {
    _useConpty: true, _useConptyDll: false, _innerPid: 4200, _pty: 19, _exitCode: 7,
    _inSocket: { destroy() { events.push('input'); } },
    _outSocket: { destroy() { events.push('output'); } },
    _conoutSocketWorker: { dispose() { events.push('worker'); } },
    _getConsoleProcessList() { assert.fail('已退出的会话不得再枚举进程'); },
    _ptyNative: { kill(id, dll) { events.push([id, dll]); } },
  });
  return { agent, events };
}

test('系统 ConPTY 自然退出并排空输出后，关闭本会话的管道、伪控制台和工作线程', () => {
  const { agent, events } = fixture();
  agent._cleanUpProcess();
  assert.deepEqual(events, ['input', [19, false], 'worker', 'output']);
  assert.equal(agent.exitCode, 7);
  agent.kill();
  assert.equal(events.length, 4);
});

test('主动关闭与退出通知相遇时不重复关闭同一个系统 ConPTY', () => {
  const { agent, events } = fixture();
  agent._getConsoleProcessList = async () => [];
  agent.kill();
  agent._cleanUpProcess();
  assert.deepEqual(events, [[19, false], 'worker', 'input', 'output']);
});

test('独立 ConPTY DLL 沿用上游的输出关闭通知', () => {
  const { agent, events } = fixture();
  agent._useConptyDll = true;
  agent._cleanUpProcess();
  assert.deepEqual(events, []);
});

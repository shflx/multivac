import { execSync } from 'node:child_process';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const settings = args.indexOf('--settings');
const command = settings < 0 ? undefined : JSON.parse(args[settings + 1]).statusLine.command;
const resume = args.indexOf('--conversation');
const id = '12345678-abcd-ef01-2345-6789abcdef01';
const report = (state, pending = false) => {
  if (command) execSync(command, { input: JSON.stringify({ conversation_id: id, agent_state: state, tool_confirmation_pending: pending }) });
};
if (resume >= 0 && args[resume + 1] === id) console.log('AGY-E2E-RESUMED');
else console.log('AGY-E2E-READY');
for await (const line of createInterface({ input: process.stdin })) {
  if (line === 'history') for (let i = 1; i <= 900; i++) console.log(`ROW-${String(i).padStart(4, '0')} ${String(i).padStart(40, '0')}`);
  if (line === 'background' || line === 'later') setTimeout(() => {
    for (let i = 1; i <= 5; i++) console.log(`${line === 'background' ? 'BKG' : 'LATER'}-${i}`);
  }, 2000);
  if (line === 'input') console.log('INPUT-OK');
  if (line === 'work') report('working');
  if (line === 'confirm') report('tool_use', true);
  if (line === 'done') report('idle');
}

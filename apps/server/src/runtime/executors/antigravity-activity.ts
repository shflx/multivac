import { closeSync, fstatSync, mkdtempSync, openSync, readSync, rmSync, watchFile, unwatchFile } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TerminalAgentActivity } from '@multivac/contracts';
import type { AntigravityActivityFactory } from '../../modules/terminals/antigravity-activity.js';
import { shellQuote } from './terminal-process.js';

const MAX_FILE_BYTES = 1024 * 1024;
const UUID_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

function activityState(state: string, confirmation: boolean): TerminalAgentActivity {
  if (confirmation) return 'waiting';
  if (['working', 'tool_use', 'reviewing'].includes(state)) return 'processing';
  return state === 'idle' ? 'idle' : 'unknown';
}

export const nativeAntigravityActivity: AntigravityActivityFactory = report => {
  let directory: string | undefined;
  let fd: number | undefined;
  try {
    directory = mkdtempSync(join(tmpdir(), 'multivac-agy-'));
    const path = join(directory, 'activity.jsonl');
    fd = openSync(path, 'wx+', 0o600);
    const activityFd = fd;
    let offset = 0;
    let partial = '';
    let closed = false;
    const invalidate = () => report(null, 'unknown');
    const checkFile = (stat: { nlink: number }) => {
      if (stat.nlink) drain();
      else { close(); invalidate(); }
    };
    function close() {
      if (closed) return;
      closed = true;
      unwatchFile(path, checkFile);
      closeSync(activityFd);
      rmSync(directory!, { recursive: true, force: true });
    }
    function drain() {
      if (closed) return;
      try {
        const size = fstatSync(activityFd).size;
        if (size < offset || size >= MAX_FILE_BYTES) throw new Error('活动文件超出读取范围。');
        if (size === offset) return;
        const bytes = Buffer.alloc(size - offset);
        const count = readSync(activityFd, bytes, 0, bytes.length, offset);
        offset += count;
        const lines = (partial + bytes.toString('utf8', 0, count)).split('\n');
        partial = lines.pop()!;
        for (const line of lines) {
          const { conversation_id: id, agent_state: state, tool_confirmation_pending: confirmation } = JSON.parse(line);
          report(id || null, activityState(state, confirmation));
        }
      } catch {
        close();
        invalidate();
      }
    }
    watchFile(path, { interval: 200, persistent: false }, checkFile);
    // 只写活动字段。追加保留轮询间隔内的首次会话 ID，且晚到的脚本不会重建已清理的文件。
    const program = `try {
      const fs = require('node:fs');
      const {conversation_id, agent_state, tool_confirmation_pending} = JSON.parse(fs.readFileSync(0, 'utf8'));
      const validId = typeof conversation_id === 'string' && new RegExp(${JSON.stringify(UUID_PATTERN)}).test(conversation_id);
      const fd = fs.openSync(process.argv[1], fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW);
      if (fs.fstatSync(fd).size < ${MAX_FILE_BYTES}) fs.writeSync(fd, JSON.stringify({
        conversation_id: validId ? conversation_id : '',
        agent_state: ${JSON.stringify(['working', 'tool_use', 'reviewing', 'idle'])}.includes(agent_state) ? agent_state : 'unknown',
        tool_confirmation_pending: tool_confirmation_pending === true
      }) + '\\n');
      fs.closeSync(fd);
    } catch {}`;
    const command = [process.execPath, '-e', program, path].map(shellQuote).join(' ');
    const settings = JSON.stringify({ statusLine: { type: 'command', command, enabled: true, padding: 0, stack_with_default: true } });
    return {
      settings,
      close,
      input(data) {
        if (!closed && (data.includes('\x03') || data === '\x1b')) {
          drain();
          invalidate();
        }
      },
    };
  } catch {
    if (fd !== undefined) closeSync(fd);
    if (directory) rmSync(directory, { recursive: true, force: true });
    return undefined;
  }
};

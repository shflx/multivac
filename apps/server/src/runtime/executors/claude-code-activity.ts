import { closeSync, fstatSync, mkdtempSync, openSync, readSync, rmSync, watchFile, unwatchFile } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeLifecycle, type ClaudeActivityFactory } from '../../modules/terminals/claude-activity.js';
import { shellQuote } from './terminal-process.js';

const EVENTS = ['SessionStart', 'UserPromptSubmit', 'Notification', 'PostToolUse', 'PostToolUseFailure', 'PermissionDenied', 'Stop', 'StopFailure', 'SessionEnd'];
const MAX_FILE_BYTES = 1024 * 1024;

export const nativeClaudeActivity: ClaudeActivityFactory = (sessionId, report) => {
  let dir: string | undefined;
  let fd: number | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), 'multivac-claude-'));
    const path = join(dir, 'events.jsonl');
    fd = openSync(path, 'wx+', 0o600);
    const eventsFd = fd;
    const lifecycle = new ClaudeLifecycle(sessionId, report);
    let offset = 0;
    let partial = '';
    let closed = false;
    const checkFile = (stat: { nlink: number }) => {
      if (stat.nlink === 0) { lifecycle.invalidate(); close(); }
      else drain();
    };
    const close = () => {
      if (closed) return;
      closed = true;
      unwatchFile(path, checkFile);
      closeSync(eventsFd);
      rmSync(dir!, { recursive: true, force: true });
    };
    const drain = () => {
      if (closed) return;
      try {
        const size = fstatSync(eventsFd).size;
        if (size < offset || size > MAX_FILE_BYTES) throw new Error();
        if (size === offset) return;
        const bytes = Buffer.alloc(size - offset);
        const count = readSync(eventsFd, bytes, 0, bytes.length, offset);
        offset += count;
        const lines = (partial + bytes.toString('utf8', 0, count)).split('\n');
        partial = lines.pop()!;
        for (const line of lines) lifecycle.event(JSON.parse(line));
      } catch {
        lifecycle.invalidate();
        close();
      }
    };
    watchFile(path, { interval: 200, persistent: false }, checkFile);
    // Hook 在 CLI 内筛掉正文、命令参数和输出，只追加活动需要的字段。没有 stdout 或权限决定。
    const program = `try {
      const fs = require('node:fs');
      const {hook_event_name, session_id, notification_type} = JSON.parse(fs.readFileSync(0, 'utf8'));
      if (!${JSON.stringify(EVENTS)}.includes(hook_event_name) || !/^[0-9a-f-]{36}$/.test(session_id)) process.exit(0);
      const fd = fs.openSync(process.argv[1], fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW);
      if (fs.fstatSync(fd).size < ${MAX_FILE_BYTES}) fs.writeSync(fd, JSON.stringify({hook_event_name, session_id, notification_type: notification_type === 'permission_prompt' ? notification_type : undefined}) + '\\n');
      fs.closeSync(fd);
    } catch {}`;
    const command = [process.execPath, '-e', program, path].map(shellQuote).join(' ');
    const settings = JSON.stringify({ hooks: Object.fromEntries(EVENTS.map(name => [name, [{ hooks: [{ type: 'command', command, timeout: 2 }] }]])) });
    return { settings, input(data) { drain(); lifecycle.input(data); }, close };
  } catch {
    if (fd !== undefined) closeSync(fd);
    if (dir) rmSync(dir, { recursive: true, force: true });
    return undefined;
  }
};

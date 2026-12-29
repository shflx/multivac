import { GLOBAL_ASSISTANT_SESSION_ID } from '@multivac/contracts';
import { useDeviceSessions } from '../../data/device-sessions.js';
import { useAssistantSession } from '../../features/assistant/assistant-session.js';
import { GlobalChat, isRunning, WorkChat } from './chat-conversation.js';
import { RunView } from './chat-run.js';
import { SessionList } from './chat-sessions.js';
import type { ChatProps, DevicePageProps, TabsActivity } from './ports.js';
import './chat.css';

/** 手机的三种会话页：全局 Multivac、工作会话、只读的任务过程。 */
export function DeviceChat({ target, active, nav }: ChatProps) {
  switch (target.kind) {
    case 'multivac': return <GlobalChat active={active} nav={nav} />;
    case 'work': return <WorkChat key={target.id} sessionId={target.id} active={active} nav={nav} />;
    case 'run': return <RunView key={target.id} sessionId={target.id} taskId={target.taskId} active={active} nav={nav} />;
  }
}

export function DeviceSessions(props: DevicePageProps) {
  return <SessionList {...props} />;
}

/** 底栏的运行标记；排队中的消息不算运行。enabled 只控制会话栏，Multivac 始终在底栏。 */
export function useConversationActivity(enabled: boolean): Pick<TabsActivity, 'multivac' | 'sessions'> {
  const session = useAssistantSession(GLOBAL_ASSISTANT_SESSION_ID, false)?.session;
  const { sessions } = useDeviceSessions(enabled);

  return {
    multivac: session !== undefined && isRunning(session),
    sessions: enabled && Boolean(sessions?.some(item => item.navigationRun?.processing)),
  };
}

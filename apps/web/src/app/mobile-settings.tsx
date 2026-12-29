import { mobileStorage } from '../data/mobile-runtime.js';
import { useId } from 'react';
import { Cpu, LogOut, Zap } from 'lucide-react';
import { Tooltip } from '../components/tooltip.js';
import { useAssistantSession } from '../features/assistant/assistant-session.js';
import { useShowMobileTaskPrompts, writeShowMobileTaskPrompts } from './mobile-preferences.js';
import './mobile-settings.css';

interface MobileSettingsViewProps {
  /** 是否为远程访问模式。 */
  remote?: boolean;
  /** 远程退出请求进行中时禁用退出按钮。 */
  logoutBusy?: boolean;
  /** 远程退出或连接错误提示。 */
  error?: string;
  /** 远程访问模式下提供的退出回调。 */
  onLogout?: () => void;
}

/**
 * 手机端「设置」页：提供真实生效的对话偏好、会话模型与连接状态展示，
 * 远程访问模式下提供「退出远程访问」入口。
 */
export function MobileSettingsView({ remote = false, logoutBusy = false, error = '', onLogout }: MobileSettingsViewProps) {
  const paired = !!mobileStorage();
  const logoutLabel = paired ? '解除配对' : '退出登录';
  const showTaskPrompts = useShowMobileTaskPrompts();
  const entry = useAssistantSession();
  const promptLabelId = useId();
  const promptHintId = useId();

  const selection = entry?.model.data?.selection;
  const selectedOption = entry?.model.data?.options.find(option => option.profileId === selection?.profileId);
  const modelName = selectedOption && selectedOption.provider === selection?.provider && selectedOption.modelId === selection.modelId
    ? selectedOption.displayName
    : selection?.modelId || (entry?.session.status === 'ready' ? '默认模型' : '正在读取…');

  const sessionStatus = entry?.session.status ?? 'loading';
  const connectionState = error || sessionStatus === 'error'
    ? { tone: 'error', label: '连接异常' }
    : sessionStatus === 'ready'
      ? { tone: 'connected', label: '已连接' }
      : { tone: 'loading', label: '连接中' };

  return (
    <section className="mobile-settings-surface" aria-label="设置">
      <header className="mobile-settings-header">
        <h1>设置</h1>
      </header>

      <div className="mobile-settings-body">
        {error && <p role="alert" className="mobile-settings-error">{error}</p>}

        <div className="mobile-settings-group">
          <h2 className="mobile-settings-group-title">对话</h2>
          <div className="mobile-settings-card">
            <div className="mobile-settings-row">
              <span className="mobile-settings-icon" aria-hidden="true">
                <Zap size={18} strokeWidth={1.8} />
              </span>
              <div className="mobile-settings-copy">
                <strong id={promptLabelId}>快捷任务提示</strong>
                <small id={promptHintId}>在输入框上方显示常用任务胶囊</small>
              </div>
              <button
                type="button"
                role="switch"
                className="preference-switch mobile-settings-switch"
                aria-labelledby={promptLabelId}
                aria-describedby={promptHintId}
                aria-checked={showTaskPrompts}
                onClick={() => writeShowMobileTaskPrompts(!showTaskPrompts)}
              >
                <span aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>

        <div className="mobile-settings-group">
          <h2 className="mobile-settings-group-title">会话与连接</h2>
          <div className="mobile-settings-card">
            <div className="mobile-settings-row">
              <span className="mobile-settings-icon" aria-hidden="true">
                <Cpu size={18} strokeWidth={1.8} />
              </span>
              <div className="mobile-settings-copy">
                <strong>当前模型</strong>
                <small title={modelName}>{modelName}</small>
              </div>
              <span className={`mobile-connection-badge ${connectionState.tone}`} role="status">
                <span className="mobile-connection-dot" aria-hidden="true" />
                {connectionState.label}
              </span>
            </div>

            {remote && onLogout && (
              <Tooltip content={logoutLabel}>
                <button
                  type="button"
                  className="mobile-settings-row mobile-settings-action danger"
                  aria-label={logoutLabel}
                  disabled={logoutBusy}
                  onClick={onLogout}
                >
                  <span className="mobile-settings-icon danger" aria-hidden="true">
                    <LogOut size={18} strokeWidth={1.8} />
                  </span>
                  <span className="mobile-settings-copy">
                    <strong>{logoutBusy ? '正在退出…' : paired ? logoutLabel : '退出远程访问'}</strong>
                    <small>{paired ? '解除后需要重新扫码连接电脑' : '仅远程访问模式显示'}</small>
                  </span>
                </button>
              </Tooltip>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

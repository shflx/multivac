import { SpeechSettingsPanel } from '../speech/speech-settings-panel.js';
import { WebSettingsPanel } from '../web-access/web-settings-panel.js';
import { useEffect, useState, type ComponentProps } from 'react';
import { Globe, Layers, Mic, Plug } from 'lucide-react';
import { SkillsPage } from '../skills/skills-page.js';
import { McpPage } from './mcp-page.js';

/** 各个页签始终保留各自草稿；能力切换内嵌在左栏顶部，取消冗余通栏顶条。 */
export function CapabilitiesPage(props: Omit<ComponentProps<typeof SkillsPage>, 'railHeader'>) {
  const [tab, setTab] = useState<'mcp' | 'skill' | 'web' | 'speech'>('mcp');
  const [speechDirty, setSpeechDirty] = useState(false), [speechBusy, setSpeechBusy] = useState(false);
  const [webDirty, setWebDirty] = useState(false), [webBusy, setWebBusy] = useState(false);
  const [skillDirty, setSkillDirty] = useState(false), [mcpDirty, setMcpDirty] = useState(false);
  const [skillBusy, setSkillBusy] = useState(false), [mcpBusy, setMcpBusy] = useState(false);
  useEffect(() => props.onDirtyChange(skillDirty || mcpDirty || webDirty || speechDirty), [skillDirty, mcpDirty, webDirty, speechDirty, props.onDirtyChange]);
  useEffect(() => props.onBusyChange(skillBusy || mcpBusy || webBusy || speechBusy), [skillBusy, mcpBusy, webBusy, speechBusy, props.onBusyChange]);
  const busy = skillBusy || mcpBusy || webBusy || speechBusy;
  const switcher = (
    <nav className="segmented capability-tabs capability-rail-tabs" aria-label="能力类型">
      <button type="button" className={tab === 'mcp' ? 'active' : ''} aria-pressed={tab === 'mcp'} disabled={busy} onClick={() => setTab('mcp')}><Plug aria-hidden="true" />MCP</button>
      <button type="button" className={tab === 'skill' ? 'active' : ''} aria-pressed={tab === 'skill'} disabled={busy} onClick={() => setTab('skill')}><Layers aria-hidden="true" />Skill</button>
      <button type="button" className={tab === 'web' ? 'active' : ''} aria-pressed={tab === 'web'} disabled={busy} onClick={() => setTab('web')}><Globe aria-hidden="true" />网页</button>
      <button type="button" className={tab === 'speech' ? 'active' : ''} aria-pressed={tab === 'speech'} disabled={busy} onClick={() => setTab('speech')}><Mic aria-hidden="true" />语音</button>
    </nav>
  );
  return <div className="capabilities-page">
    <div hidden={tab !== 'web'}>
      <section className="projects-page mcp-page capabilities-web-page" aria-label="网页能力管理">
        <div className="sessions-layout projects-layout mcp-layout">
          <div className="project-list-pane">
            {switcher}
            <div className="session-list project-list" role="list" aria-label="网页能力">
              <div role="listitem">
                <button type="button" className="selected" aria-current="true">
                  <span className="mcp-list-icon"><Globe aria-hidden="true" /></span>
                  <span className="session-list-copy"><strong>网页搜索与读取</strong><small>服务商配置</small></span>
                </button>
              </div>
            </div>
          </div>
          <WebSettingsPanel {...props} active={props.active && tab === 'web'} onDirtyChange={setWebDirty} onBusyChange={setWebBusy} />
        </div>
      </section>
    </div>
    <div hidden={tab !== 'speech'}>
      <section className="projects-page mcp-page" aria-label="语音能力管理">
        <div className="sessions-layout projects-layout mcp-layout">
          <div className="project-list-pane">
            {switcher}
            <div className="session-list project-list">
              <button type="button" className="selected" aria-current="true">
                <span className="mcp-list-icon"><Mic aria-hidden="true" /></span>
                <span className="session-list-copy"><strong>语音识别</strong><small>服务商配置</small></span>
              </button>
            </div>
          </div>
          <SpeechSettingsPanel {...props} active={props.active && tab === 'speech'} onDirtyChange={setSpeechDirty} onBusyChange={setSpeechBusy} />
        </div>
      </section>
    </div>
    <div hidden={tab !== 'mcp'}><McpPage {...props} railHeader={switcher} active={props.active && tab === 'mcp'} onDirtyChange={setMcpDirty} onBusyChange={setMcpBusy} /></div>
    <div hidden={tab !== 'skill'}><SkillsPage {...props} railHeader={switcher} active={props.active && tab === 'skill'} onDirtyChange={setSkillDirty} onBusyChange={setSkillBusy} /></div>
  </div>;
}

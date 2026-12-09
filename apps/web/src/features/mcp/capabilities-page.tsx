import { SpeechSettingsPanel } from '../speech/speech-settings-panel.js';
import { WebSettingsPanel } from '../web-access/web-settings-panel.js';
import { useEffect, useState, type ComponentProps } from 'react';
import { Boxes, Globe, Layers, Mic, Plug } from 'lucide-react';
import { SkillsPage } from '../skills/skills-page.js';
import { McpPage } from './mcp-page.js';

type BuiltinCapabilityId = 'web' | 'speech';

const BUILTIN_CAPABILITIES: readonly { id: BuiltinCapabilityId; title: string; subtitle: string; icon: typeof Globe }[] = [
  { id: 'web', title: '网页搜索与读取', subtitle: '服务商配置', icon: Globe },
  { id: 'speech', title: '语音识别', subtitle: '服务商配置', icon: Mic },
];

/** 各个页签始终保留各自草稿；能力切换内嵌在左栏顶部，取消冗余通栏顶条。 */
export function CapabilitiesPage(props: Omit<ComponentProps<typeof SkillsPage>, 'railHeader'>) {
  const [tab, setTab] = useState<'mcp' | 'skill' | 'builtin'>('mcp');
  const [builtinItem, setBuiltinItem] = useState<BuiltinCapabilityId>('web');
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
      <button type="button" className={tab === 'builtin' ? 'active' : ''} aria-pressed={tab === 'builtin'} disabled={busy} onClick={() => setTab('builtin')}><Boxes aria-hidden="true" />内置</button>
    </nav>
  );
  return <div className="capabilities-page">
    <div hidden={tab !== 'builtin'}>
      <section className="projects-page mcp-page capabilities-web-page" aria-label="内置能力管理">
        <div className="sessions-layout projects-layout mcp-layout">
          <div className="project-list-pane">
            {switcher}
            <div className="session-list project-list" role="list" aria-label="内置能力">
              {BUILTIN_CAPABILITIES.map(item => {
                const Icon = item.icon;
                const selected = builtinItem === item.id;
                return <div key={item.id} role="listitem">
                  <button
                    type="button"
                    className={selected ? 'selected' : undefined}
                    aria-current={selected || undefined}
                    disabled={busy}
                    onClick={() => setBuiltinItem(item.id)}
                  >
                    <span className="mcp-list-icon"><Icon aria-hidden="true" /></span>
                    <span className="session-list-copy"><strong>{item.title}</strong><small>{item.subtitle}</small></span>
                  </button>
                </div>;
              })}
            </div>
          </div>
          <div className="capabilities-builtin-detail" hidden={builtinItem !== 'web'}>
            <WebSettingsPanel {...props} active={props.active && tab === 'builtin' && builtinItem === 'web'} onDirtyChange={setWebDirty} onBusyChange={setWebBusy} />
          </div>
          <div className="capabilities-builtin-detail" hidden={builtinItem !== 'speech'}>
            <SpeechSettingsPanel {...props} active={props.active && tab === 'builtin' && builtinItem === 'speech'} onDirtyChange={setSpeechDirty} onBusyChange={setSpeechBusy} />
          </div>
        </div>
      </section>
    </div>
    <div hidden={tab !== 'mcp'}><McpPage {...props} railHeader={switcher} active={props.active && tab === 'mcp'} onDirtyChange={setMcpDirty} onBusyChange={setMcpBusy} /></div>
    <div hidden={tab !== 'skill'}><SkillsPage {...props} railHeader={switcher} active={props.active && tab === 'skill'} onDirtyChange={setSkillDirty} onBusyChange={setSkillBusy} /></div>
  </div>;
}

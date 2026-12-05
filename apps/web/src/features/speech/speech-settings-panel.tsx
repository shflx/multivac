import { useEffect, useRef, useState } from 'react';
import { Mic } from 'lucide-react';
import type { SpeechSettings } from '@multivac/contracts';
import { SettingsCard, SettingsRow } from '../../components/settings-card.js';
import { useConfirm } from '../../components/confirm-card.js';
import { getSpeechSettings, saveSpeechSettings } from '../../data/speech-api.js';
import { TaskFilter } from '../tasks/task-filter.js';
import '../web-access/web-settings.css';

interface Props {
  active: boolean;
  discardSignal: number;
  onDirtyChange: (dirty: boolean) => void;
  onBusyChange: (busy: boolean) => void;
}

export function SpeechSettingsPanel({ active, discardSignal, onDirtyChange, onBusyChange }: Props) {
  const [snapshot, setSnapshot] = useState<SpeechSettings | null>(null);
  const [provider, setProvider] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const confirm = useConfirm();
  const generation = useRef(0);
  const dirty = !!snapshot && (snapshot.provider !== provider || snapshot.enabled !== enabled || !!key);
  const hasKey = snapshot?.configured && provider === snapshot.provider;
  const disabled = busy || needsRefresh || snapshot?.source === 'environment';

  function adopt(value: SpeechSettings) {
    setSnapshot(value);
    setProvider(value.provider);
    setEnabled(value.enabled);
    setKey('');
    setNeedsRefresh(false);
  }

  async function load() {
    const id = ++generation.current;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const value = await getSpeechSettings();
      if (id === generation.current) adopt(value);
    } catch {
      if (id === generation.current) {
        setError('无法读取语音配置。');
        setNeedsRefresh(true);
      }
    } finally {
      if (id === generation.current) setBusy(false);
    }
  }

  useEffect(() => {
    if (!active) { setKey(''); return; }
    void load();
    return () => { generation.current++; };
  }, [active, discardSignal]);
  useEffect(() => { onDirtyChange(dirty); return () => onDirtyChange(false); }, [dirty, onDirtyChange]);
  useEffect(() => { onBusyChange(active && busy); return () => onBusyChange(false); }, [active, busy, onBusyChange]);

  async function save(clearKey = false) {
    if (!snapshot || disabled) return;
    setBusy(true);
    setError('');
    setNotice('');
    const apiKey = key.trim();
    setKey('');
    try {
      adopt(await saveSpeechSettings({ revision: snapshot.revision, provider, enabled,
        ...(clearKey ? { clearKey: true } : apiKey ? { apiKey } : {}) }));
      setNotice(clearKey ? '密钥已移除，语音已停用。' : '已保存，新配置立即生效。');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法确认保存结果。');
      setNeedsRefresh(true);
    } finally { setBusy(false); }
  }

  return <div className="web-settings-panel" data-speech-settings>
    <SettingsCard title="语音输入" description="录音会发送给所选服务商转写。识别结果填入草稿，由你确认后发送。">
      {snapshot && <>
        {snapshot.source === 'environment' && <p className="web-settings-locked" role="status">当前由环境变量配置。移除语音环境变量并重启服务后，可在此修改。</p>}
        <SettingsRow label="启用语音输入">
          <button type="button" role="switch" aria-label="启用语音输入" className="preference-switch" aria-checked={enabled} disabled={disabled}
            onClick={() => { setEnabled(!enabled); setNotice(''); }}><span aria-hidden="true" /></button>
        </SettingsRow>
        <SettingsRow label="服务商">
          <TaskFilter label="服务商" name="语音服务商" icon={Mic} appearance="field" className="compact-select web-settings-select" portal disabled={disabled}
            value={provider} options={snapshot.providers.some(option => option.id === provider) ? snapshot.providers : [...snapshot.providers, { id: provider, label: '不可用的服务商' }]}
            onChange={value => { setProvider(value); setKey(''); setNotice(''); }} />
        </SettingsRow>
        <SettingsRow label="API Key" hint={hasKey ? '已配置。留空保留现有密钥。' : '尚未配置。请填写独立的语音密钥。'}>
          <input type="password" aria-label="语音 API Key" autoComplete="new-password" spellCheck={false} maxLength={4096}
            value={key} disabled={disabled} onChange={event => { setKey(event.target.value); setNotice(''); }} />
        </SettingsRow>
      </>}
      <div className="web-settings-actions">
        {snapshot && <button type="button" className="primary-button compact" aria-label="保存语音配置"
          disabled={disabled || !dirty || (enabled && !hasKey && !key.trim())} onClick={() => void save()}>保存</button>}
        {(dirty || needsRefresh) && <button type="button" disabled={busy} className="secondary-button compact" onClick={() => void load()}>刷新配置</button>}
        {hasKey && <button type="button" disabled={disabled || dirty} className="web-settings-remove" onClick={async () => {
          if (await confirm({ title: '移除语音 API Key？', description: '移除密钥后，语音输入将停用。', tone: 'danger', confirmLabel: '移除密钥' })) await save(true);
        }}>移除密钥</button>}
        {busy && <span role="status">正在处理…</span>}
        {notice && <span className="web-settings-saved" role="status">{notice}</span>}
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
    </SettingsCard>
  </div>;
}

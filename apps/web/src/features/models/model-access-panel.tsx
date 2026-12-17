import { AlertCircle, Cable, CheckCircle2, KeyRound, LoaderCircle, RefreshCw, Trash2, X } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { MODEL_CHECK_TTL_MS, type ModelAccessCommand, type ModelAccessSnapshot, type ModelConnectionCheck, type ModelProfile } from '@multivac/contracts';
import { newCommandId } from '../../data/command-id.js';
import {
  cancelModelCheck, configureModelApiKey, getModelAccessReceipt,
  MODEL_ACCESS_MESSAGES, ModelAccessApiError, revokeModelApiKey, startModelCheck,
} from '../../data/model-access-api.js';
import { useConfirm } from '../../components/confirm-card.js';
import { Tooltip } from '../../components/tooltip.js';
import type { SavedFlash } from '../../components/saved-mark.js';
import { ModelSection, type ModelSavedPart } from './model-section.js';

/** 编辑配置期间暂停 API Key 与连接检查操作，原因写在按钮提示里，不另占正文。 */
const EDITING_HINT = '正在编辑配置：保存或取消后才能操作';

/** 检查结果的说法；取消、过期、失效只说明上次结果不再适用，不暗示模型不可用。 */
const CHECK_LABELS = {
  checking: '正在检查', passed: '连接成功', failed: '连接失败', cancelled: '已取消',
  'timed-out': '检查超时', invalidated: '配置已变化，需重新检查', expired: '上次检查已过期',
};
/** 只有成功、失败与超时是当前有效的检查结论，才显示原因与检查时间。 */
const CONCLUSIVE = new Set(['passed', 'failed', 'timed-out']);

/** 检查时间只写到分钟（如“9/29 21:47”），与原型一致；完整时间在 dateTime 里。 */
function shortTime(value: string): string {
  return new Date(value).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function checkTone(check: ModelConnectionCheck | undefined): '' | 'ok' | 'failed' {
  if (check?.status === 'passed') return 'ok';
  return check?.status === 'failed' || check?.status === 'timed-out' ? 'failed' : '';
}

/**
 * 模型详情里的“API Key”与“连接检查”两节（按原型）。认证状态与连接检查分开建模：
 * 可用状态按配置与认证自动判断，连接检查只是按已保存的配置实际连一次，不改变可用状态。
 * 编辑配置时两节仍然显示，但暂停操作并写明原因。
 */
export function ModelAccessPanel({ profile, profileRevision, active, locked, editing, saved, onBusy, onSnapshot, snapshot, refresh, accessIssue }: {
  profileRevision: number;
  profile: ModelProfile; active: boolean; locked: boolean;
  /** 正在编辑这个配置：操作暂停，未提交的 Key 清空。 */
  editing: boolean;
  saved: SavedFlash<ModelSavedPart>;
  onSnapshot: (snapshot: ModelAccessSnapshot) => void;
  snapshot: ModelAccessSnapshot | null;
  refresh: () => Promise<void>;
  accessIssue: string | null;
  onBusy: (busy: boolean) => void;
}) {
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const targetId = useId();
  const reviewedCommand = useRef<string | null>(null);
  const confirm = useConfirm();
  useEffect(() => {
    if (!active || editing) setApiKey('');
  }, [active, editing]);
  useEffect(() => { onBusy(busy); return () => onBusy(false); }, [busy, onBusy]);
  const observedCredential = snapshot?.credentials.find((entry) => entry.profileId === profile.profileId);
  const coherent = snapshot?.revision === profileRevision && observedCredential?.provider === profile.provider;
  const credential = coherent ? observedCredential : undefined;
  const stored = credential?.storedApiKey === true;
  const availability = coherent ? snapshot?.availability.find((entry) => entry.profileId === profile.profileId) : undefined;
  const check = coherent ? snapshot?.checks.find((entry) => entry.profileId === profile.profileId) : undefined;
  useLayoutEffect(() => {
    setApiKey('');
    setNotice(null);
  }, [profile.provider, profile.endpoint]);
  useEffect(() => {
    const command = credential?.lastCommand;
    if (command && ['begun', 'unconfirmed'].includes(command.state) && reviewedCommand.current !== command.commandId) {
      setPendingId(command.commandId);
    }
  }, [credential]);
  const checking = check?.status === 'checking';
  const disabled = !active || locked || busy || pendingId !== null || !coherent || editing;

  async function mutate(action: 'configure' | 'revoke' | 'check', expected?: Pick<ModelAccessCommand, 'revision' | 'accessRevision'>) {
    if (expected && (!stored || expected.revision !== profileRevision || expected.accessRevision !== snapshot?.accessRevision)) {
      setIssue('撤销未提交。操作目标或凭据状态已更新，请核对当前目标后重新发起撤销。');
      return;
    }
    if (!snapshot || disabled) return;
    if (action === 'configure' && (!credential?.configurable || !apiKey.trim())) return;
    if (action === 'check' && (checking || !availability?.authenticated)) return;
    const secret = action === 'configure' ? apiKey : '';
    setApiKey('');
    const command = { commandId: newCommandId(), profileId: profile.profileId,
      revision: profileRevision, accessRevision: snapshot.accessRevision };
    setBusy(true); setIssue(null); setNotice(null);
    if (action !== 'check') setPendingId(command.commandId);
    try {
      const result = action === 'configure' ? await configureModelApiKey({ ...command, apiKey: secret })
        : action === 'revoke' ? await revokeModelApiKey(command) : await startModelCheck(command);
      if (result.state === 'begun' || result.state === 'unconfirmed') setIssue(MODEL_ACCESS_MESSAGES.CREDENTIAL_RESULT_UNKNOWN);
      else {
        setPendingId(null);
        if (result.errorCode) setIssue(MODEL_ACCESS_MESSAGES[result.errorCode]);
        else if (action !== 'check' && result.replayed) setNotice('原命令已消费，新的输入没有重复写入。');
        else if (action !== 'check') saved.flash('key');
      }
      await refresh();
    } catch (error) {
      const code = error instanceof ModelAccessApiError ? error.code : 'ACCESS_UNAVAILABLE';
      setIssue(MODEL_ACCESS_MESSAGES[code]);
      if (code !== 'CREDENTIAL_RESULT_UNKNOWN') setPendingId(null);
      await refresh();
    } finally { setApiKey(''); setBusy(false); }
  }
  // 确认时核对弹窗打开时的版本，避免用新目标或新凭据执行旧确认。
  const latestMutate = useRef<typeof mutate | null>(null);
  useLayoutEffect(() => {
    latestMutate.current = mutate;
    return () => { latestMutate.current = null; };
  });
  async function revoke() {
    if (!snapshot || disabled || !stored) return;
    const expected = { revision: profileRevision, accessRevision: snapshot.accessRevision };
    const confirmed = await confirm({
      title: '撤销 API Key？',
      description: `撤销提供方 ${profile.provider} 已保存的 API Key。`,
      details: ['撤销后使用该提供方的模型变为未认证，需要重新配置 API Key 才能使用。'],
      tone: 'danger',
      confirmLabel: '撤销',
    });
    if (confirmed) void latestMutate.current?.('revoke', expected);
  }
  async function reconcile() {
    if (!pendingId || busy) return;
    setBusy(true);
    try {
      const result = await getModelAccessReceipt(pendingId);
      if (result.state !== 'begun') {
        reviewedCommand.current = pendingId;
        setPendingId(null);
        setIssue(result.errorCode ? MODEL_ACCESS_MESSAGES[result.errorCode] : null);
        setNotice(result.errorCode ? null : '原命令结果已确认。');
      }
      await refresh();
    } catch (error) {
      if (error instanceof ModelAccessApiError && error.code === 'NOT_FOUND') {
        reviewedCommand.current = pendingId;
        setPendingId(null);
        setIssue('原命令尚未接收，密钥没有自动重发；请刷新后重新输入。');
      } else setIssue(error instanceof ModelAccessApiError ? error.message : MODEL_ACCESS_MESSAGES.ACCESS_UNAVAILABLE);
    }
    finally { setBusy(false); }
  }
  async function cancel() {
    if (!check) return;
    try { const next = await cancelModelCheck(check.checkId); onSnapshot(next); }
    catch (error) { setIssue(error instanceof ModelAccessApiError ? error.message : MODEL_ACCESS_MESSAGES.ACCESS_UNAVAILABLE); }
  }
  // 状态只用一个短词表达；保存规则等低频说明收进标题旁的说明气泡。
  const keyState = !credential ? { tone: 'pending', label: '状态待刷新' }
    // 用“已配置”而非“已保存”，避免与保存后短暂出现的“已保存”提示重复。
    : stored ? { tone: 'stored', label: '已配置' }
    : availability?.authenticated ? { tone: 'external', label: '已通过其他方式认证' }
    : { tone: 'missing', label: '未配置' };
  const keyRules = <>Key 只保存在本机，提交后输入框随即清空，页面不显示已保存的值。同一提供方的模型共用这个 Key，更换或撤销后需要重新检查连接。</>;
  const checkRule = `检查按已保存的配置实际连接一次，结果 ${MODEL_CHECK_TTL_MS / 60_000} 分钟内有效；可用状态按配置与认证自动判断，不以检查结果为准。`;
  const tone = checkTone(check);
  return <div className="model-access-panel">
    <ModelSection title="API Key" saved={saved} target="key" className="model-key-section" info={keyRules}
      status={<span className={`model-key-state ${keyState.tone}`}>{keyState.label}</span>}>
      {credential && !credential.configurable && <p className="section-hint" role="status">{MODEL_ACCESS_MESSAGES.CREDENTIAL_UNSUPPORTED}</p>}
      <form onSubmit={(event) => { event.preventDefault(); void mutate('configure'); }} className="model-key-form">
        {/* 提供方与端点已在上方配置中展示，这里仅保留给读屏作为输入框的描述。 */}
        <span id={targetId} className="model-key-target sr-only">提供方 {profile.provider} · {profile.endpoint ?? '提供方默认地址'}</span>
        <input type="password" aria-label="API Key" autoComplete="off" aria-describedby={targetId}
          placeholder={stored ? '输入新的 API Key 以更换' : '输入 API Key'}
          value={coherent ? apiKey : ''} disabled={disabled || !credential?.configurable} onChange={(event) => setApiKey(event.target.value)} />
        {/* 小节标题已写明 API Key，按钮只写动作；无障碍名称保留完整说法。 */}
        <Tooltip content={editing ? EDITING_HINT : undefined}>
          <button type="submit" className="secondary-button" aria-label={stored ? '更换 API Key' : '配置 API Key'} aria-describedby={targetId}
            disabled={disabled || !credential?.configurable || !apiKey.trim()}>
            <KeyRound aria-hidden="true" />{stored ? '更换' : '配置'}</button>
        </Tooltip>
        {/* 没有保存的 Key 时没有可撤销的，不显示“撤销”；撤销是破坏性操作，默认弱化，悬停时才显示危险色。 */}
        {stored && <Tooltip content={editing ? EDITING_HINT : undefined}>
          <button type="button" className="secondary-button model-key-revoke" aria-label="撤销 API Key" disabled={disabled} onClick={() => void revoke()}>
            <Trash2 aria-hidden="true" />撤销</button>
        </Tooltip>}
      </form>
      {issue && <p role="alert" className="model-access-issue">{issue}</p>}
      {accessIssue && <div className="model-access-issue" role="alert">
        <p>{accessIssue}</p>
        <button type="button" className="secondary-button compact" onClick={() => void refresh()}>
          <RefreshCw aria-hidden="true" />重试读取认证状态</button>
      </div>}
      {notice && <p role="status" className="model-access-notice">{notice}</p>}
      {pendingId && <button type="button" className="secondary-button compact model-access-reconcile" disabled={busy} onClick={() => void reconcile()}>
        <RefreshCw aria-hidden="true" />查询原命令结果</button>}
    </ModelSection>
    <ModelSection title="连接检查" className="model-check-section" info={checkRule}>
      <div className="model-check-row">
        <div className={`model-check-state ${tone}`} role="status" data-check-id={check?.checkId} data-check-status={check?.status}>
          {checking ? <LoaderCircle className="spin" aria-hidden="true" />
            : tone === 'ok' ? <CheckCircle2 aria-hidden="true" />
            : tone === 'failed' ? <AlertCircle aria-hidden="true" /> : <Cable aria-hidden="true" />}
          <strong>{check ? CHECK_LABELS[check.status] : '尚未检查'}</strong>
          {check && CONCLUSIVE.has(check.status) && check.errorCode && <span>{MODEL_ACCESS_MESSAGES[check.errorCode]}</span>}
          {/* 只显示检查时间，有效期放在提示里。 */}
          {check && CONCLUSIVE.has(check.status) && check.checkedAt && <time dateTime={check.checkedAt} title={check.expiresAt ? `结果有效至 ${shortTime(check.expiresAt)}` : undefined}>{shortTime(check.checkedAt)}</time>}
        </div>
        {/* 刷新只重新读取认证与检查状态，作为状态旁的轻量图标，不与“检查连接”并排混淆。 */}
        <Tooltip content="刷新认证与连接状态">
          <button type="button" className="icon-button model-check-refresh" aria-label="刷新认证与连接状态" onClick={() => void refresh()}>
            <RefreshCw aria-hidden="true" /></button>
        </Tooltip>
        <div className="model-check-actions">
          {/* 检查进行中时同一个按钮变为“取消检查”，不另加按钮。 */}
          {checking ? <button type="button" className="secondary-button" onClick={() => void cancel()}><X aria-hidden="true" />取消检查</button>
            : <Tooltip content={editing ? EDITING_HINT : undefined}>
              <button type="button" className="secondary-button" disabled={disabled || !availability?.authenticated}
                onClick={() => void mutate('check')}><Cable aria-hidden="true" />检查连接</button>
            </Tooltip>}
        </div>
      </div>
    </ModelSection>
  </div>;
}

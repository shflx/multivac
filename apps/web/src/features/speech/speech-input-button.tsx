import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { LoaderCircle, Mic, Square, X } from 'lucide-react';
import { SPEECH_MAX_SECONDS } from '@multivac/contracts';
import { getSpeechStatus, transcribeSpeech } from '../../data/speech-api.js';
import { useOptionalWorkbenchEvents } from '../workbench/workbench-sync-provider.js';
import { getMobileBridge } from '../../data/mobile-bridge.js';
import { recordNativeSpeech } from './native-speech.js';
import { recordSpeech } from './record-speech.js';
import './speech-input.css';

interface RecordingRun { controller: AbortController; stop?: () => void }

type Phase = 'idle' | 'requesting' | 'recording' | 'finishing' | 'transcribing';

function browserRestriction(): string {
  const { protocol, hostname } = window.location;
  if (!window.isSecureContext || (protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(hostname))) {
    return '远程语音输入需要 HTTPS。';
  }
  if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode || !window.AudioContext) return '此浏览器不支持麦克风录音。';
  return '';
}

interface SpeechInputProps {
  disabled: boolean;
  onText: (text: string) => void;
  onErrorChange?: (error: string) => void;
  /** 从其他入口请求录音：语音状态就绪后开始一次，并通过 onAutoStart 告知请求已处理。 */
  autoStart?: boolean;
  onAutoStart?: () => void;
  /** 录音或转写期间为 true，外层据此保留控件。 */
  onActiveChange?: (active: boolean) => void;
}

export function SpeechInputButton({ disabled, onText, onErrorChange, autoStart = false, onAutoStart, onActiveChange }: SpeechInputProps) {
  const bridge = getMobileBridge();
  const restriction = bridge ? '' : browserRestriction();
  const [status, setStatus] = useState<Awaited<ReturnType<typeof getSpeechStatus>> | null>(null);
  const [statusError, setStatusError] = useState(false);
  const [permission, setPermission] = useState<PermissionState>('prompt');
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState('');
  const [elapsed, setElapsed] = useState(0);
  const active = useRef<RecordingRun | null>(null);
  const statusRequest = useRef<AbortController | null>(null);
  const onTextRef = useRef(onText);
  onTextRef.current = onText;
  const onErrorChangeRef = useRef(onErrorChange);
  onErrorChangeRef.current = onErrorChange;
  const onActiveChangeRef = useRef(onActiveChange);
  onActiveChangeRef.current = onActiveChange;
  // 阶段切换会替换按钮；焦点原本在控件内时移到新阶段的主控件，避免落回页面开头。
  const root = useRef<HTMLDivElement>(null);
  const focusInside = useRef(false);

  useEffect(() => {
    onErrorChangeRef.current?.(error);
  }, [error]);

  useEffect(() => {
    onActiveChangeRef.current?.(phase !== 'idle');
  }, [phase]);

  function refresh() {
    if (restriction) return;
    statusRequest.current?.abort();
    const controller = new AbortController();
    statusRequest.current = controller;
    void getSpeechStatus(controller.signal).then(value => {
      if (controller.signal.aborted) return;
      setStatus(value);
      setStatusError(false);
    }, () => {
      if (controller.signal.aborted) return;
      setStatus(null);
      setStatusError(true);
    });
  }

  function cancel() {
    active.current?.controller.abort();
    active.current = null;
    setPhase('idle');
  }

  useEffect(() => {
    refresh();
    window.addEventListener('focus', refresh);
    window.addEventListener('pagehide', cancel);
    return () => {
      window.removeEventListener('focus', refresh);
      window.removeEventListener('pagehide', cancel);
      statusRequest.current?.abort();
      active.current?.controller.abort();
    };
  }, [restriction]);
  useOptionalWorkbenchEvents(event => {
    if (event.type === 'speech-settings.changed' || event.type === 'workbench.connected') refresh();
  });
  useEffect(() => {
    if (bridge || restriction) return;
    let closed = false;
    let state: PermissionStatus | undefined;
    const update = () => { if (state) setPermission(state.state); };
    void navigator.permissions?.query({ name: 'microphone' as PermissionName }).then(value => {
      if (closed) return;
      state = value;
      update();
      state.addEventListener('change', update);
    }).catch(() => {});
    return () => { closed = true; state?.removeEventListener('change', update); };
  }, [bridge, restriction]);
  useEffect(() => {
    if (phase !== 'recording') return;
    const start = performance.now();
    const timer = window.setInterval(() => setElapsed(Math.floor((performance.now() - start) / 1000)), 200);
    return () => window.clearInterval(timer);
  }, [phase]);

  useLayoutEffect(() => {
    const element = root.current;
    if (!element || !focusInside.current) return;
    const current = document.activeElement;
    if (current && current !== document.body && !element.contains(current)) return;
    const target = phase === 'recording' ? '.recording' : phase === 'idle' ? 'button' : 'button:last-of-type';
    element.querySelector<HTMLButtonElement>(`${target}:not(:disabled)`)?.focus();
  }, [phase]);

  const blocked = restriction || (!bridge && permission === 'denied' ? '请在浏览器设置中允许访问麦克风。' : '') ||
    (statusError ? '无法读取语音状态。' : status === null ? '正在读取语音状态。' : !status.available ? '语音输入未启用。' : '') ||
    (disabled ? '输入框尚未就绪。' : '');

  async function start() {
    if (blocked || active.current || !status) return;
    const controller = new AbortController();
    const run: RecordingRun = { controller };
    active.current = run;
    setError('');
    setElapsed(0);
    setPhase('requesting');
    try {
      const maxSeconds = Math.max(1, Math.min(SPEECH_MAX_SECONDS, status.maxSeconds));
      const onRecording = () => setPhase('recording');
      const recording = bridge
        ? recordNativeSpeech(bridge, maxSeconds, controller.signal, onRecording)
        : recordSpeech(maxSeconds, controller.signal, onRecording);
      run.stop = recording.stop;
      const wav = await recording.result;
      if (controller.signal.aborted) return;
      setPhase('transcribing');
      const { text } = await transcribeSpeech(wav, controller.signal);
      if (controller.signal.aborted) return;
      if (text.trim()) onTextRef.current(text);
      else setError('未识别到文字，请重试。');
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (!bridge && cause instanceof DOMException && (cause.name === 'NotAllowedError' || cause.name === 'SecurityError')) {
        setPermission('denied');
      } else if (cause instanceof DOMException && ['NotFoundError', 'NotReadableError'].includes(cause.name)) {
        setError('无法访问麦克风，请检查设备。');
      } else setError(cause instanceof Error ? cause.message : '语音输入失败，请重试。');
    } finally {
      if (active.current === run) { active.current = null; setPhase('idle'); }
    }
  }

  // 状态读取完才能判断能否录音；不能录音时说明原因，不让点击没有反应。
  const statusKnown = Boolean(restriction) || statusError || status !== null;
  useEffect(() => {
    if (!autoStart || !statusKnown) return;
    if (blocked) onErrorChangeRef.current?.(blocked);
    else void start();
    onAutoStart?.();
  }, [autoStart, statusKnown]);

  const time = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')}`;
  return <div className="speech-input" ref={root}
    onFocus={() => { focusInside.current = true; }}
    onBlur={event => { if (event.relatedTarget && !root.current?.contains(event.relatedTarget)) focusInside.current = false; }}>
    {phase === 'idle' ? <span title={blocked || '开始录音'}>
      <button type="button" className="speech-input-action" aria-label={blocked ? `开始录音（${blocked}）` : '开始录音'} disabled={!!blocked}
        onClick={() => void start()}><Mic aria-hidden="true" /></button>
    </span> : <>
      {phase === 'recording' ? <button type="button" className="speech-input-action recording" aria-label="停止录音并转写"
        onClick={() => { setPhase('finishing'); active.current?.stop?.(); }}><Square aria-hidden="true" /><span>{time}</span></button>
        : <span className="speech-input-progress" role="status"><LoaderCircle className="spin" aria-hidden="true" />
          {phase === 'requesting' ? '等待麦克风' : phase === 'finishing' ? '结束录音' : '正在转写'}</span>}
      <button type="button" className="speech-input-action" aria-label={phase === 'transcribing' ? '取消转写' : '取消录音'}
        onClick={cancel}><X aria-hidden="true" /></button>
    </>}
    {!onErrorChange && error && <span role="alert" className="speech-input-error" title={error}>{error}</span>}
  </div>;
}

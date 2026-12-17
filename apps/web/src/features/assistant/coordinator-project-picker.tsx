import { useEffect, useId, useLayoutEffect, useRef, useState, type ChangeEvent, type KeyboardEvent, type RefObject } from 'react';
import { Folder, Search, TriangleAlert, X } from 'lucide-react';
import { Tooltip } from '../../components/tooltip.js';
import type { CoordinatorProject } from './coordinator-project.js';
import { advanceComposerHashTrigger, consumeComposerHashTrigger, hashTriggerAtSelection, type ComposerHashTrigger, type ComposerHashTriggerReplacement } from './composer-hash-trigger.js';
import './daily-reference-picker.css';
import './coordinator-project-picker.css';

type Picker = { kind: 'menu'; query: string } | { kind: 'typed'; trigger: ComposerHashTrigger };
type DraftEdit = { text: string; trigger: ComposerHashTrigger | null } | ComposerHashTriggerReplacement;

export function useCoordinatorProjectPicker(
  project: CoordinatorProject | undefined, active: boolean, busy: boolean,
  composer: RefObject<HTMLTextAreaElement | null>, text: string, update: (text: string) => void,
) {
  const [picker, setPicker] = useState<Picker | null>(null);
  const [index, setIndex] = useState(0);
  const pendingEdit = useRef<DraftEdit | null>(null);
  const popup = useRef<HTMLDivElement>(null);
  // 从胶囊打开时，Esc 关闭后把焦点还给胶囊；从 + 菜单或 # 打开时仍回到输入框。
  const chipToggle = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const activeOption = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const hintId = useId();
  const open = Boolean(project && active && !busy && picker);
  const trigger = picker?.kind === 'typed' ? picker.trigger : null;
  const query = trigger?.query ?? (picker?.kind === 'menu' ? picker.query : '');
  const options = project?.state?.projects.filter(item => item.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())) ?? [];
  const position = Math.min(index, options.length - 1);
  const activeId = position >= 0 ? `${listId}-${position}` : undefined;
  const current = project?.state?.project;
  const chooseDisabled = !project?.state || project.pending || Boolean(project.readError);
  const dismiss = () => setPicker(null);

  // 等共享会话发布新草稿再打开弹层或恢复光标，避免用旧 value 覆盖这次输入。
  useLayoutEffect(() => {
    const edit = pendingEdit.current;
    pendingEdit.current = null;
    if (!edit || edit.text !== text) return;
    if ('caret' in edit) composer.current?.setSelectionRange(edit.caret, edit.caret);
    else {
      setIndex(0);
      setPicker(edit.trigger ? { kind: 'typed', trigger: edit.trigger } : null);
    }
  }, [text, composer]);

  useEffect(() => { if (busy || !active) setPicker(null); }, [active, busy]);
  const refresh = project?.refresh;
  useEffect(() => {
    if (!open) return;
    refresh?.();
    const outside = (event: PointerEvent) => {
      const path = event.composedPath();
      if (event.target !== composer.current && !(popup.current && path.includes(popup.current))
        && !(chipToggle.current && path.includes(chipToggle.current))) setPicker(null);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open, composer, refresh]);
  useEffect(() => { if (open && picker?.kind === 'menu') search.current?.focus(); }, [open, picker?.kind]);
  useEffect(() => { activeOption.current?.scrollIntoView({ block: 'nearest' }); }, [activeId, query]);
  useEffect(() => {
    const input = composer.current;
    if (!open || !input || !trigger) return;
    const check = () => { if (!hashTriggerAtSelection(trigger, input)) setPicker(null); };
    input.addEventListener('selectionchange', check);
    return () => input.removeEventListener('selectionchange', check);
  }, [open, trigger, composer]);

  async function select(projectId: string | null) {
    if (!project || chooseDisabled) return;
    const input = composer.current;
    const before = input?.value;
    const replacement = trigger && input ? consumeComposerHashTrigger(input, trigger) : null;
    if (trigger && !replacement) { dismiss(); return; }
    dismiss();
    input?.focus();
    if (await project.select(projectId) && trigger && replacement && input && input === composer.current &&
      input.value === before && hashTriggerAtSelection(trigger, input)) {
      pendingEdit.current = replacement;
      update(replacement.text);
    }
  }

  // 解除关联与 # 触发无关，不改动草稿；胶囊随之隐藏，焦点交还输入框。
  function unlink() {
    if (!project || chooseDisabled) return;
    dismiss();
    composer.current?.focus();
    void project.select(null);
  }

  function openMenu(from: HTMLElement | null) {
    opener.current = from;
    setIndex(0);
    setPicker({ kind: 'menu', query: '' });
  }

  function pickerKeys(event: KeyboardEvent): boolean {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return false;
    if (event.key === 'Escape') { dismiss(); (picker?.kind === 'menu' && opener.current?.isConnected ? opener.current : composer.current)?.focus(); }
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') setIndex(Math.max(0, Math.min(options.length - 1, position + (event.key === 'ArrowDown' ? 1 : -1))));
    else if (event.key === 'Enter' && !event.shiftKey) { const item = options[position]; if (item) void select(item.projectId); }
    else return false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  }

  function onChange(event: ChangeEvent<HTMLTextAreaElement>) {
    if (!project || !active || busy || project.pending) return;
    const { value: after, selectionStart: caret } = event.currentTarget;
    const input = event.nativeEvent;
    const next = advanceComposerHashTrigger(trigger, text, after, caret,
      input instanceof InputEvent && input.data === '#' && input.inputType === 'insertText');
    if (next || trigger) pendingEdit.current = { text: after, trigger: next };
  }

  return {
    onChange, dismiss,
    onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => open && Boolean(trigger) && pickerKeys(event),
    inputProps: open && trigger ? { 'aria-controls': listId, 'aria-activedescendant': activeId } : {},
    openMenu: project && {
      disabled: !active || busy || project.pending,
      status: current?.status === 'available' ? `当前：${current.name}` : current?.status === 'unavailable' ? '关联项目已不可用'
        : project.readError ? '读取项目关联失败' : project.state ? '未关联项目' : '正在读取项目…',
      open: () => openMenu(null),
    },
    // 仅在已关联时出现；项目名与解除是两个并列按钮，避免嵌套交互元素。
    chip: project && current && (() => {
      const available = current.status === 'available';
      const hint = busy ? '运行结束后才能更改关联项目' : available
        ? `新任务默认归入「${current.name}」，点击切换项目` : '关联的项目已不可用，点击重新选择或解除关联';
      const menuOpen = open && picker?.kind === 'menu';
      return <div className={`composer-project-chip${available ? '' : ' unavailable'}`} role="group" aria-label="关联项目">
        <Tooltip content={hint} side="top">
          <button ref={chipToggle} type="button" className="composer-project-chip-main"
            aria-label={available ? `关联项目：${current.name}` : '关联项目不可用'} aria-describedby={hintId}
            aria-expanded={menuOpen} aria-controls={menuOpen ? listId : undefined} disabled={!active || busy || project.pending}
            onClick={event => { if (menuOpen) dismiss(); else openMenu(event.currentTarget); }}>
            {available ? <Folder aria-hidden="true" /> : <TriangleAlert aria-hidden="true" />}
            <span className="composer-project-chip-name">{available ? current.name : '项目不可用'}</span>
          </button>
        </Tooltip>
        <Tooltip content="解除项目关联" side="top">
          <button type="button" className="composer-project-chip-remove" aria-label={available ? `解除关联项目：${current.name}` : '解除不可用的关联项目'}
            disabled={busy || chooseDisabled} onClick={unlink}><X aria-hidden="true" /></button>
        </Tooltip>
        <div id={hintId} hidden>{hint}</div>
      </div>;
    })(),
    status: project && <>
      {project.pending && <div className="daily-reference-status" role="status">正在更新项目关联…</div>}
      {project.changeError && <div className="agent-invoke-error" role="alert">{project.changeError}</div>}
    </>,
    view: open && <div className="agent-invoke-menu daily-reference-menu coordinator-project-picker" ref={popup}
      onBlur={event => { if (picker?.kind === 'menu' && !event.currentTarget.contains(event.relatedTarget) && event.relatedTarget !== chipToggle.current) dismiss(); }}
      onKeyDown={event => { if (picker?.kind === 'menu' && event.key === 'Escape') pickerKeys(event); }}>
      <div className="agent-invoke-heading"><strong>关联项目</strong></div>
      {picker?.kind === 'menu' && <label className="agent-invoke-search"><Search aria-hidden="true" />
        <input ref={search} aria-label="搜索项目" placeholder="按项目名称搜索…" aria-controls={listId} aria-activedescendant={activeId}
          value={query} onChange={event => { setIndex(0); setPicker({ kind: 'menu', query: event.currentTarget.value }); }} onKeyDown={pickerKeys} />
      </label>}
      {project?.readError ? <div className="agent-invoke-error" role="alert"><span>{project.readError}</span>
        <button type="button" onMouseDown={event => event.preventDefault()} onClick={project.refresh}>重试</button></div>
        : !project?.state ? <div className="daily-reference-status" role="status">正在读取项目…</div>
          : !options.length && <div className="daily-reference-status">{query.trim() ? '没有匹配的项目' : '没有可关联的项目'}</div>}
      <div className="agent-invoke-options" id={listId} role="listbox" aria-label="项目">
        {options.map((item, i) => <button key={item.projectId} id={`${listId}-${i}`} ref={i === position ? activeOption : undefined} type="button" role="option"
          aria-selected={item.projectId === current?.projectId} data-active={i === position} disabled={chooseDisabled}
          onMouseDown={event => event.preventDefault()} onClick={() => void select(item.projectId)}>
          <span className="agent-option-copy"><strong>{item.name}</strong></span>
        </button>)}
      </div>
      <div className="agent-invoke-footer">
        <span>作为后续创建任务的默认项目，不改变目录权限</span>
        {picker?.kind === 'menu' && current && <button type="button" className="agent-invoke-button" disabled={chooseDisabled}
          onClick={unlink}>解除项目关联</button>}
      </div>
    </div>,
  };
}

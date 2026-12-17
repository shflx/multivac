import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { CircleAlert, Layers, Search, SearchX, SlidersHorizontal, SquareSlash, X } from 'lucide-react';
import { parseSkillInvocation, skillInvocation, type SkillAvailability } from '@multivac/contracts';
import { newCommandId } from '../../data/command-id.js';
import { Tooltip } from '../../components/tooltip.js';
import { skillApi } from './skills-store.js';
import { useOptionalWorkbenchEvents } from '../workbench/workbench-sync-provider.js';
import './skill-picker.css';

const CAP_GROUP_PREVIEW_LIMIT = 5;

function EmbeddedSkillList({
  items,
  selectedSkillId,
  filter,
  onSelect,
}: {
  items: SkillAvailability[];
  selectedSkillId: string | undefined;
  filter: string;
  onSelect: (item: SkillAvailability) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const query = filter.trim().toLowerCase();
  const filtered = items.filter((i) =>
    `${i.record.name} ${i.record.displayName} ${i.record.description}`.toLowerCase().includes(query),
  );
  const ordered = selectedSkillId
    ? [...filtered.filter((i) => i.record.skillId === selectedSkillId), ...filtered.filter((i) => i.record.skillId !== selectedSkillId)]
    : filtered;
  const canToggle = !query && ordered.length > CAP_GROUP_PREVIEW_LIMIT;
  const visible = canToggle && !expanded ? ordered.slice(0, CAP_GROUP_PREVIEW_LIMIT) : ordered;

  return <>
    <div className="cap-heading">
      <span>Skill</span>
      {canToggle && (
        <button type="button" className="cap-heading-action" onClick={() => setExpanded(value => !value)}>
          {expanded ? '收起' : `全部 ${ordered.length}`}
        </button>
      )}
    </div>
    {!ordered.length ? (
      <p className="cap-empty">{query ? '没有匹配的 Skill' : '暂无可用 Skill'}</p>
    ) : (
      <div role="listbox" aria-label="选择 Skill" className="cap-list">
        {visible.map((item) => (
          <Tooltip key={item.record.skillId} content={item.available ? item.record.description : item.reasons.join('；')}>
            <button
              type="button"
              role="option"
              className="cap-row"
              aria-selected={selectedSkillId === item.record.skillId}
              aria-disabled={!item.available}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                if (!item.available) return;
                onSelect(item);
              }}
            >
              <Layers className="cap-icon" aria-hidden="true" />
              <span className="cap-title">{item.record.displayName}</span>
              {!item.available
                ? <CircleAlert className="cap-warn" aria-label="不可用" />
                : item.record.projectId ? <span className="cap-meta">项目</span> : null}
            </button>
          </Tooltip>
        ))}
      </div>
    )}
  </>;
}

/**
 * 选择只更新原草稿；身份首行显示为标签，不向用户暴露存储编码。
 * 两种打开方式：草稿以 / 开头时按草稿筛选（选择后替换这段命令）；
 * 点击底栏的 Skill 按钮时在弹层内搜索（选择后保留已输入的正文）。
 * 内置命令只在 / 输入时列在 Skill 之前；选择后清空草稿并立即执行，不作为消息发送。
 */
export function useSkillPicker(
  sessionId: string,
  draft: string,
  update: (text: string) => void,
  focusComposer: () => void = () => {},
  enabled = true,
  commands: ComposerCommand[] = [],
) {
  const [preferenceError, setPreferenceError] = useState('');
  const [items, setItems] = useState<SkillAvailability[]>([]),
    [index, setIndex] = useState(0),
    [dismissed, setDismissed] = useState(false),
    [manual, setManual] = useState(false),
    [search, setSearch] = useState('');
  const searchRef = useRef<HTMLInputElement>(null),
    activeRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const selected = parseSkillInvocation(draft),
    text = selected?.text ?? draft;
  const typed = !selected && /^\/[^\n]*$/u.test(text);
  const open = enabled && !dismissed && (typed || manual);

  const refresh = () => {
    // 远程对话没有 Skill 目录权限，也不挂载工作台同步。
    if (!enabled) return;
    void skillApi<SkillAvailability[]>(`/catalog?sessionId=${encodeURIComponent(sessionId)}`)
      .then(setItems)
      .catch(() => setItems([]));
  };
  useEffect(() => {
    refresh();
  }, [sessionId, enabled]);
  useOptionalWorkbenchEvents((e) => {
    if (enabled && (e.type === 'skill.changed' || e.type === 'workbench.connected')) refresh();
  });

  const query = (typed ? text.slice(1).replace(/^Skill\s*/iu, '') : search).trim().toLowerCase();
  const choices = items
    .filter((i) =>
      `${i.record.name} ${i.record.displayName} ${i.record.description}`.toLowerCase().includes(query),
    )
    .slice(0, 20);
  const commandChoices = typed ? commands.filter((c) => `${c.name} ${c.description}`.toLowerCase().includes(query)) : [];
  const total = commandChoices.length + choices.length;
  useEffect(() => {
    setIndex(0);
    setDismissed(false);
  }, [text, search]);
  useEffect(() => {
    if (open) activeRef.current?.scrollIntoView({ block: 'nearest' });
  }, [open, index]);
  useEffect(() => {
    if (manual) searchRef.current?.focus({ preventScroll: true });
  }, [manual]);

  const close = () => {
    if (manual) {
      setManual(false);
      setSearch('');
      focusComposer();
    } else setDismissed(true);
  };
  const run = (command: ComposerCommand) => {
    if (command.disabledReason) return;
    update('');
    command.run();
    focusComposer();
  };
  /** 键盘序号先覆盖内置命令，再覆盖 Skill。 */
  const chooseAt = (n: number) => {
    if (n < commandChoices.length) run(commandChoices[n]!);
    else if (choices[n - commandChoices.length]) choose(choices[n - commandChoices.length]!);
  };
  const choose = (item: SkillAvailability) => {
    if (!item.available) return;
    // 按草稿筛选时替换掉 / 命令；从按钮打开时保留已输入的正文。
    update(skillInvocation(item.record, item.record.displayName) + (typed ? '' : text));
    setManual(false);
    setSearch('');
    focusComposer();
  };
  /** 草稿输入框与弹层搜索框共用的键盘操作；已处理时返回 true。 */
  const navigate = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return false;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return true;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setIndex(
        (n) => (n + (event.key === 'ArrowDown' ? 1 : -1) + total) % Math.max(1, total),
      );
      return true;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      chooseAt(index);
      return true;
    }
    return false;
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => (typed && open ? navigate(event) : false);

  async function toggleRelevance(item: SkillAvailability) {
    try {
      const p = await skillApi<{ revision: number; hidden: boolean }>(
        `/preference?skillId=${encodeURIComponent(item.record.skillId)}&sessionId=${encodeURIComponent(sessionId)}`,
      );
      await skillApi('/preference', {
        commandId: newCommandId(),
        skillId: item.record.skillId,
        sessionId,
        projectId: null,
        revision: p.revision,
        hidden: !item.closed,
      });
      setPreferenceError('');
    } catch (error) {
      setPreferenceError((error as Error).message);
    }
    refresh();
  }

  const openMenu = () => {
    setDismissed(false);
    setSearch('');
    setManual(true);
  };

  const trigger = enabled ? (
    <Tooltip content="选择 Skill，也可以在输入框开头输入 /" side="top">
      <button
        type="button"
        className="skill-invoke-button"
        aria-label="选择 Skill"
        aria-expanded={open}
        aria-controls={menuId}
        onMouseDown={(e) => {
          if (open) e.preventDefault();
        }}
        onClick={() => {
          if (open) close();
          else openMenu();
        }}
      >
        <Layers aria-hidden="true" />
        <span>Skill</span>
      </button>
    </Tooltip>
  ) : null;

  const renderEmbedded = (onDismiss: () => void, embeddedFilter = '') => (
    <EmbeddedSkillList
      items={items}
      selectedSkillId={selected?.ref.skillId}
      filter={embeddedFilter}
      onSelect={(item) => {
        choose(item);
        onDismiss();
      }}
    />
  );

  const renderContent = (embedded: boolean, onDismiss: () => void, embeddedFilter = '') => {
    const isTyped = !embedded && typed;
    const embeddedQuery = embeddedFilter.trim().toLowerCase();
    const listChoices = embedded
      ? items.filter((i) => `${i.record.name} ${i.record.displayName} ${i.record.description}`.toLowerCase().includes(embeddedQuery)).slice(0, 20)
      : choices;
    const listCommands = isTyped ? commandChoices : [];
    const listTotal = listCommands.length + listChoices.length;
    return (
    <>
      {!embedded && (
        <div className="skill-picker-heading">
          <strong>{listCommands.length ? '命令与 Skill' : '选择 Skill'}</strong>
          <span>{isTyped ? '继续输入以筛选' : '仅用于本条消息'}</span>
        </div>
      )}
      {!embedded && !isTyped && (
        <div className="skill-picker-search">
          <Search aria-hidden="true" />
          <input
            ref={searchRef}
            aria-label="搜索 Skill"
            placeholder="搜索 Skill…"
            autoComplete="off"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={navigate}
            aria-controls={`${menuId}-options`}
          />
        </div>
      )}
      <div role="listbox" aria-label="选择 Skill" id={`${menuId}-options`} className="skill-picker-options">
        {listCommands.map((command, n) => (
          <button
            type="button"
            role="option"
            aria-selected={n === index}
            aria-disabled={Boolean(command.disabledReason)}
            key={`command:${command.name}`}
            ref={n === index ? activeRef : undefined}
            onMouseDown={(e) => e.preventDefault()}
            onMouseEnter={() => setIndex(n)}
            onClick={() => run(command)}
          >
            <span className="skill-option-icon">
              <SquareSlash aria-hidden="true" />
            </span>
            <span className="skill-option-copy">
              <strong>
                {command.name}
                <em>内置</em>
              </strong>
              <small>{command.disabledReason ?? command.description}</small>
            </span>
            {command.disabledReason && <CircleAlert className="skill-option-status" aria-label="不可用" />}
          </button>
        ))}
        {listChoices.map((item, i) => { const n = i + listCommands.length; return (
          <button
            type="button"
            role="option"
            aria-selected={n === index}
            aria-disabled={!item.available}
            key={item.record.skillId}
            ref={n === index ? activeRef : undefined}
            onMouseDown={(e) => e.preventDefault()}
            onMouseEnter={() => setIndex(n)}
            onClick={() => {
              choose(item);
              if (embedded && item.available) onDismiss();
            }}
          >
            <span className="skill-option-icon">
              <Layers aria-hidden="true" />
            </span>
            <span className="skill-option-copy">
              <strong>
                {item.record.displayName}
                {item.record.projectId && <em>项目</em>}
              </strong>
              <small>{item.available ? item.record.description : item.reasons.join('；')}</small>
            </span>
            {!item.available && <CircleAlert className="skill-option-status" aria-label="不可用" />}
          </button>
        ); })}
      </div>
      {!listTotal && (
        <div className="skill-picker-empty">
          <SearchX aria-hidden="true" />
          <strong>{(embedded ? embeddedQuery : query) ? '没有匹配的 Skill' : '还没有可用的 Skill'}</strong>
          <span>{(embedded ? embeddedQuery : query) ? '试试其他关键词' : '可在 管理 · 能力 中导入'}</span>
        </div>
      )}
      {!embedded && items.length > 0 && (
        <details className="skill-picker-manage">
          <summary>
            <SlidersHorizontal aria-hidden="true" />
            调整此会话的 Skill
          </summary>
          <div className="skill-picker-relevance">
            {items.map((item) => (
              <label key={item.record.skillId}>
                <input type="checkbox" checked={!item.closed} onChange={() => void toggleRelevance(item)} />
                <span>{item.record.displayName}</span>
              </label>
            ))}
          </div>
          <p>只控制此会话的候选范围，不改变工具权限。</p>
          {preferenceError && <p role="alert">{preferenceError}</p>}
        </details>
      )}
      {!embedded && (
        <div className="skill-picker-footer">
          <span>按需加载正文与资料</span>
          <span className="skill-picker-keys" aria-hidden="true">
            <span><kbd>↑↓</kbd>切换</span>
            <span><kbd>↵</kbd>选择</span>
            <span><kbd>esc</kbd>关闭</span>
          </span>
        </div>
      )}
    </>
  );
  };

  const draftForText = (value: string) => selected ? skillInvocation(selected.ref, selected.label) + value : value;
  return {
    text,
    draftForText,
    onKeyDown,
    openMenu,
    dismiss: () => {
      setDismissed(true);
      setManual(false);
    },
    renderEmbedded,
    trigger,
    update: (value: string) => update(draftForText(value)),
    view: (
      <>
        {selected && (
          <div className="composer-skill">
            <Layers aria-hidden="true" />
            <span title={selected.label}>Skill · {selected.label}</span>
            <Tooltip content="移除 Skill" side="top">
              <button type="button" aria-label="移除 Skill" onClick={() => update(selected.text)}>
                <X aria-hidden="true" />
              </button>
            </Tooltip>
          </div>
        )}
        {open && (
          <div
            className="skill-picker-menu"
            id={menuId}
            onBlur={(e) => {
              if (manual && !e.currentTarget.contains(e.relatedTarget)) {
                setManual(false);
                setSearch('');
              }
            }}
          >
            {renderContent(false, close)}
          </div>
        )}
      </>
    ),
  };
}

/** 输入区内置命令：/ 菜单中选择后直接执行；不可执行时给出原因并保持可见。 */
export interface ComposerCommand {
  name: string;
  description: string;
  disabledReason: string | null;
  run: () => void;
}

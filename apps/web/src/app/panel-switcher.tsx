import { useWorkspaces } from '../features/workspace/workspace-sessions-provider.js';
import { workspaceName } from '../features/workspace/workspaces.js';
import type { Location, Direction } from './navigation-history.js';
import { ArrowLeft, ArrowRight, ChevronUp, Columns2, LayoutDashboard, MoreHorizontal, Search, X, type LucideIcon } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { MultivacIcon } from '../components/multivac-icon.js';
import { captureFocusReturn, restoreFocusReturn } from '../components/focus-return.js';
import { CommandPalette, PaletteFooter } from './command-palette.js';
import { searchJumpItems } from './jump-search.js';
import {
  MANAGEMENT_PAGES,
  managementPage,
  MANAGEMENT_PAGE_KEYWORDS,
  frequentManagementPages,
  type ManagementPageId,
} from './management-nav.js';
import {
  PANEL_ORDER,
  defaultPanelIndex,
  panelForDigit,
  stepPanelIndex,
  type ShellPanel,
} from './shell-shortcuts.js';
import { Keys, MOD_KEY } from './shortcut-help.js';

const GRID_COLUMNS = 3;

type SearchableEntry =
  | {
    id: string;
    kind: 'panel';
    panel: ShellPanel;
    digit: number;
    label: string;
    hint: string;
    keywords: readonly string[];
    icon: LucideIcon | typeof MultivacIcon;
    current: boolean;
  }
  | {
    id: string;
    kind: 'page';
    pageId: ManagementPageId;
    label: string;
    hint: string;
    keywords: readonly string[];
    icon: LucideIcon;
    current: boolean;
  };

function Highlight({ text, query }: { text: string; query: string }) {
  const term = query.trim().split(/\s+/u)[0] ?? '';
  const at = term ? text.toLowerCase().indexOf(term.toLowerCase()) : -1;
  return at < 0 ? text : <>{text.slice(0, at)}<mark>{text.slice(at, at + term.length)}</mark>{text.slice(at + term.length)}</>;
}

interface HistoryProps {
  back: Location | undefined;
  forward: Location | undefined;
  onMove: (step: Direction) => void;
}

function HistoryControls({ back, forward, onMove }: HistoryProps) {
  const { workspaces } = useWorkspaces();
  return <span className="history-controls">
    {([-1, 1] as const).map(step => {
      const target = step < 0 ? back : forward;
      const Icon = step < 0 ? ArrowLeft : ArrowRight;
      const action = step < 0 ? '返回' : '前进';
      const key = MOD_KEY === '⌘' ? (step < 0 ? '⌘[' : '⌘]') : (step < 0 ? 'Alt+←' : 'Alt+→');
      const name = !target ? '' : target.kind === 'home' ? 'Multivac 首页'
        : target.kind === 'workspace' ? workspaceName(workspaces, target.id) : managementPage(target.id).label;
      return <button key={step} type="button" disabled={!target} aria-label={`${action}${name ? `到${name}` : ''}（${key}）`} onClick={() => onMove(step)}>
        <Icon aria-hidden="true" />
        {target && <span className="history-tip" aria-hidden="true"><span>{action}到{name}</span><kbd>{key}</kbd></span>}
      </button>;
    })}
  </span>;
}

interface PanelSwitcherProps extends HistoryProps {
  /** 当前所在的面板：管理叠在现场之上时算“管理”。 */
  current: ShellPanel;
  /** 当前或上次停留的管理子页。 */
  currentPage: ManagementPageId;
  onPick: (panel: ShellPanel) => void;
  onPickPage: (page: ManagementPageId) => void;
  onClose: () => void;
}

/**
 * ⌘G 面板跳转：
 * - 顶部保留 3 个主视图（Multivac / 工作区 / 管理），默认选中下一个主视图，保留 ⌘G→↵ 与 1–3 直达；
 * - 中间平铺「常用」5 个管理子页（按近期访问频次动态演进）；
 * - 底部「全部页面」默认收起为一行，点击或按 →/↵ 展开为 3 列紧凑网格；
 * - 直接输入中英文关键词可实时筛选全部主视图与 15 个管理子页。
 */
export function PanelSwitcher({ current, currentPage, onPick, onPickPage, onClose, back, forward, onMove }: PanelSwitcherProps) {
  const [query, setQuery] = useState('');
  const [allOpen, setAllOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string>(() => `panel:${PANEL_ORDER[defaultPanelIndex(current)]!}`);
  const [previousFocus] = useState(() => captureFocusReturn());
  // 打开面板时读取一次常用页，避免同一次打开过程中顺序抖动。
  const [frequentIds] = useState<ManagementPageId[]>(() => frequentManagementPages(4));
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  const panelEntries: Extract<SearchableEntry, { kind: 'panel' }>[] = useMemo(() => [
    {
      id: 'panel:assistant', kind: 'panel', panel: 'assistant', digit: 1,
      label: 'Multivac', hint: '和 Multivac 对话，交代与安排工作',
      keywords: ['Multivac', '助手', '首页', '对话', 'assistant'],
      icon: MultivacIcon, current: current === 'assistant',
    },
    {
      id: 'panel:workspace', kind: 'panel', panel: 'workspace', digit: 2,
      label: '工作区', hint: '工作会话，并排或聚焦地干活',
      keywords: ['工作区', '会话', '终端', 'workspace'],
      icon: Columns2, current: current === 'workspace',
    },
    {
      id: 'panel:management', kind: 'panel', panel: 'management', digit: 3,
      label: '管理', hint: '打理日常事务、知识应用与系统设置',
      keywords: ['管理', 'management'],
      icon: LayoutDashboard, current: current === 'management',
    },
  ], [current]);

  const pageEntries: Extract<SearchableEntry, { kind: 'page' }>[] = useMemo(() => (
    MANAGEMENT_PAGES.map((page) => ({
      id: `page:${page.id}`,
      kind: 'page' as const,
      pageId: page.id,
      label: page.label,
      hint: '管理页面',
      keywords: MANAGEMENT_PAGE_KEYWORDS[page.id],
      icon: page.icon,
      current: current === 'management' && currentPage === page.id,
    }))
  ), [current, currentPage]);

  const frequentEntries = useMemo(
    () => frequentIds
      .map((id) => pageEntries.find((entry) => entry.pageId === id))
      .filter((entry): entry is Extract<SearchableEntry, { kind: 'page' }> => Boolean(entry)),
    [frequentIds, pageEntries],
  );

  const trimmed = query.trim();
  const filteredEntries = useMemo(
    () => (trimmed ? searchJumpItems([...panelEntries, ...pageEntries], trimmed) : []),
    [trimmed, panelEntries, pageEntries],
  );

  // 按视觉行组织可选条目，支持在主视图、单行常用栏与全部页面 3 列网格间自然地 ↑↓←→ 导航。
  const navRows: string[][] = useMemo(() => {
    if (trimmed) return filteredEntries.map((entry) => [entry.id]);
    const rows: string[][] = panelEntries.map((entry) => [entry.id]);
    rows.push([...frequentEntries.map((entry) => `freq:${entry.pageId}`), 'toggle:all']);
    if (allOpen) {
      for (let i = 0; i < pageEntries.length; i += GRID_COLUMNS) {
        rows.push(pageEntries.slice(i, i + GRID_COLUMNS).map((entry) => entry.id));
      }
    }
    return rows;
  }, [trimmed, filteredEntries, panelEntries, frequentEntries, allOpen, pageEntries]);

  const flatIds = useMemo(() => navRows.flat(), [navRows]);
  const activeId = flatIds.includes(selectedId) ? selectedId : (flatIds[0] ?? '');

  useLayoutEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    bodyRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [activeId, query, allOpen]);

  function restoreFocus(): void {
    restoreFocusReturn(previousFocus);
  }

  function close(): void {
    restoreFocus();
    onClose();
  }

  function pickPanel(panel: ShellPanel): void {
    restoreFocus();
    onClose();
    onPick(panel);
  }

  function pickPage(pageId: ManagementPageId): void {
    restoreFocus();
    onClose();
    onPickPage(pageId);
  }

  function activateById(id: string): void {
    if (!id) return;
    if (id === 'toggle:all') {
      setAllOpen((open) => !open);
      return;
    }
    if (id.startsWith('panel:')) {
      pickPanel(id.slice('panel:'.length) as ShellPanel);
      return;
    }
    if (id.startsWith('freq:')) {
      pickPage(id.slice('freq:'.length) as ManagementPageId);
      return;
    }
    if (id.startsWith('page:')) {
      pickPage(id.slice('page:'.length) as ManagementPageId);
    }
  }

  function findPosition(id: string): [number, number] {
    for (let r = 0; r < navRows.length; r += 1) {
      const c = navRows[r]!.indexOf(id);
      if (c >= 0) return [r, c];
    }
    return [0, 0];
  }

  function handleKeyDown(event: KeyboardEvent): void {
    event.stopPropagation();
    if (!dialogRef.current?.contains(document.activeElement)) inputRef.current?.focus({ preventScroll: true });

    if (event.key === 'Tab') {
      event.preventDefault();
      const controls = [...(dialogRef.current?.querySelectorAll<HTMLElement>('.palette-search input, .palette-search button:enabled') ?? [])];
      const index = controls.findIndex(item => item === document.activeElement);
      controls[(index + (event.shiftKey ? -1 : 1) + controls.length) % controls.length]?.focus();
      return;
    }
    if (document.activeElement?.closest('.palette-search button') && (event.key === 'Enter' || event.key === ' ')) return;

    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'g') {
      event.preventDefault();
      if (query) setQuery('');
      const currentPanelIdx = activeId.startsWith('panel:')
        ? PANEL_ORDER.indexOf(activeId.slice('panel:'.length) as ShellPanel)
        : PANEL_ORDER.indexOf(current);
      const nextPanel = PANEL_ORDER[stepPanelIndex(currentPanelIdx, event.shiftKey ? -1 : 1)]!;
      setSelectedId(`panel:${nextPanel}`);
      return;
    }

    if ((event.metaKey || event.ctrlKey) && ['j', 'b', 'k'].includes(event.key.toLowerCase())) {
      event.preventDefault();
      return;
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      if (query) {
        setQuery('');
        setSelectedId(`panel:${PANEL_ORDER[defaultPanelIndex(current)]!}`);
      } else {
        close();
      }
      return;
    }

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!navRows.length) return;
      const [r, c] = findPosition(activeId);
      const nextRow = (r + (event.key === 'ArrowDown' ? 1 : -1) + navRows.length) % navRows.length;
      const rowItems = navRows[nextRow]!;
      setSelectedId(rowItems[Math.min(c, rowItems.length - 1)]!);
      return;
    }

    if (!trimmed && (event.key === 'ArrowRight' || event.key === 'ArrowLeft')) {
      const [r, c] = findPosition(activeId);
      const rowItems = navRows[r]!;
      if (activeId === 'toggle:all' && event.key === 'ArrowRight' && !allOpen) {
        event.preventDefault();
        setAllOpen(true);
        if (pageEntries[0]) setSelectedId(pageEntries[0].id);
        return;
      }
      if (rowItems.length > 1) {
        event.preventDefault();
        const nextCol = (c + (event.key === 'ArrowRight' ? 1 : -1) + rowItems.length) % rowItems.length;
        setSelectedId(rowItems[nextCol]!);
        return;
      }
    }

    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      activateById(activeId);
      return;
    }

    // 筛选框为空时，数字键 1–3 直接跳主视图，保持原有的零延迟肌肉记忆。
    if (!query && !event.isComposing && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const panel = panelForDigit(event.key);
      if (panel) {
        event.preventDefault();
        pickPanel(panel);
      }
    }
  }

  const keyDownRef = useRef(handleKeyDown);
  keyDownRef.current = handleKeyDown;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => keyDownRef.current(event);
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, []);

  return (
    <CommandPalette title="面板跳转" onClose={close} dialogRef={dialogRef} panel>
      <div className="palette-search panel-switcher-search">
        <Search aria-hidden="true" />
        <input
          ref={inputRef}
          role="combobox"
          aria-label="跳转到主视图或管理页面"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={activeId ? `${listId}-${activeId}` : undefined}
          placeholder="跳转到…"
          value={query}
          onChange={(event) => {
            const next = event.target.value;
            setQuery(next);
            if (!next.trim()) setSelectedId(`panel:${PANEL_ORDER[defaultPanelIndex(current)]!}`);
            else setSelectedId('');
          }}
        />
        {query ? (
          <button type="button" className="icon-button" aria-label="清空筛选" onClick={() => {
            setQuery('');
            setSelectedId(`panel:${PANEL_ORDER[defaultPanelIndex(current)]!}`);
            inputRef.current?.focus();
          }}>
            <X />
          </button>
        ) : (
          <span className="panel-switcher-cycle"><Keys keys={[MOD_KEY, 'G']} /></span>
        )}
        <HistoryControls back={back} forward={forward} onMove={step => { close(); onMove(step); }} />
      </div>

      {trimmed ? (
        filteredEntries.length ? (
          <div ref={bodyRef} id={listId} className="palette-list" role="listbox" aria-label="匹配页面">
            {filteredEntries.map((entry) => {
              const Icon = entry.icon;
              const selected = entry.id === activeId;
              return (
                <button
                  key={entry.id}
                  type="button"
                  id={`${listId}-${entry.id}`}
                  role="option"
                  aria-selected={selected}
                  aria-current={entry.current ? 'true' : undefined}
                  className={`palette-item panel-switcher-sub${selected ? ' selected' : ''}`}
                  onClick={() => activateById(entry.id)}
                >
                  <Icon className="panel-switcher-inline-icon" aria-hidden="true" />
                  <span className="palette-text">
                    <span className="palette-title">
                      <strong><Highlight text={entry.label} query={query} /></strong>
                      {entry.current && <em className="palette-current">当前</em>}
                    </span>
                    <small>{entry.hint}</small>
                  </span>
                </button>
              );
            })}
          </div>
        ) : (
          <div className="palette-empty">
            <Search aria-hidden="true" />
            <strong>没有匹配“{trimmed}”的页面</strong>
          </div>
        )
      ) : (
        <div ref={bodyRef} id={listId} className="palette-list panel-switcher-body" role="listbox" aria-label="面板与管理页面">
          <div className="panel-switcher-mains">
            {panelEntries.map((entry) => {
              const Icon = entry.icon;
              const selected = entry.id === activeId;
              return (
                <button
                  key={entry.id}
                  type="button"
                  id={`${listId}-${entry.id}`}
                  role="option"
                  aria-selected={selected}
                  aria-current={entry.current ? 'true' : undefined}
                  className={`palette-item panel-switcher-main${selected ? ' selected' : ''}`}
                  onClick={() => activateById(entry.id)}
                >
                  <span className="palette-icon"><Icon aria-hidden="true" /></span>
                  <span className="palette-text">
                    <strong>{entry.label}</strong>
                    <small>{entry.hint}</small>
                  </span>
                  {entry.current ? <em className="palette-current">当前</em> : <kbd aria-hidden="true">{entry.digit}</kbd>}
                </button>
              );
            })}
          </div>

          <div className="panel-switcher-section">
            <div className="panel-switcher-quickbar">
              {frequentEntries.map((entry) => {
                const Icon = entry.icon;
                const id = `freq:${entry.pageId}`;
                const selected = id === activeId;
                return (
                  <button
                    key={id}
                    type="button"
                    id={`${listId}-${id}`}
                    role="option"
                    aria-selected={selected}
                    aria-current={entry.current ? 'true' : undefined}
                    className={`panel-switcher-chip${selected ? ' selected' : ''}${entry.current ? ' current' : ''}`}
                    onClick={() => activateById(id)}
                  >
                    <Icon aria-hidden="true" />
                    <span>{entry.label}</span>
                  </button>
                );
              })}
              <button
                type="button"
                id={`${listId}-toggle:all`}
                role="option"
                aria-selected={activeId === 'toggle:all'}
                aria-expanded={allOpen}
                aria-label={allOpen ? '收起全部页面' : '展开全部页面'}
                title={allOpen ? '收起全部页面' : '展开全部页面'}
                className={`panel-switcher-all-trigger${activeId === 'toggle:all' ? ' selected' : ''}`}
                onClick={() => activateById('toggle:all')}
              >
                {allOpen ? <ChevronUp aria-hidden="true" /> : <MoreHorizontal aria-hidden="true" />}
              </button>
            </div>

            {allOpen && (
              <div className="panel-switcher-grid">
                {pageEntries.map((entry) => {
                  const Icon = entry.icon;
                  const selected = entry.id === activeId;
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      id={`${listId}-${entry.id}`}
                      role="option"
                      aria-selected={selected}
                      aria-current={entry.current ? 'true' : undefined}
                      className={`panel-switcher-cell${selected ? ' selected' : ''}${entry.current ? ' current' : ''}`}
                      onClick={() => activateById(entry.id)}
                    >
                      <Icon aria-hidden="true" />
                      <span>{entry.label}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      <PaletteFooter panel />
    </CommandPalette>
  );
}

import { useLayoutEffect, useRef, useState } from 'react';
import type { GitBranches, GitPin, GitDetail, GitDiff, GitHistory, GitWork } from '@multivac/contracts';
import { GitRequestError, sessionGit } from '../../data/session-git-api.js';
import { switchBranch, type GitScene } from './git-scene.js';

type Results = { catalog?: GitBranches; stale?: boolean; work?: GitWork; history?: GitHistory; detail?: GitDetail; diff?: GitDiff; notice?: string };
type Load = Results & { pending: boolean; error?: string };
type ActiveBranch = {
  generation: string;
  catalog: GitBranches;
  stale?: boolean;
  last?: { results: Results; selected: GitScene['history']['selected'] };
};
export type UpdateGit = (change: (scene: GitScene) => GitScene) => void;

export function currentRef(catalog: GitBranches) {
  return catalog.head.branch ? `refs/heads/${catalog.head.branch}` : null;
}

function snapshot(catalog: GitBranches, newOnly: boolean): GitPin | null {
  const { head, selected } = catalog;
  if (!selected) return head.kind === 'commit' ? { mode: 'all', tip: head.sha } : null;
  const { ref, tip } = selected;
  return newOnly && head.kind === 'commit' && currentRef(catalog) !== ref
    ? { mode: 'new', ref, tip, base: head.sha } : { mode: 'all', ref, tip };
}

export function useSessionGit(id: string, root: string, scene: GitScene, update: UpdateGit) {
  const [load, setLoad] = useState<Load>({ pending: true });
  const [refresh, setRefresh] = useState(0);
  const [more, setMore] = useState(0);
  const cache = useRef<{ key: string; results: Results; more: number } | null>(null);
  const { scope } = scene;
  const query = scope === 'history' ? scene.history.query : '';
  const selected = scene[scope].selected;
  const { ref, newOnly } = scene.history;
  const generation = JSON.stringify([id, root, scope, refresh]);
  const key = JSON.stringify([generation, ref, newOnly, query]);
  const branch = useRef<ActiveBranch | null>(null);
  const [filter, setFilter] = useState<string | null>(null);
  const [options, setOptions] = useState<GitBranches>();
  const [pickerError, setPickerError] = useState('');
  const latest = useRef(update); latest.current = update;
  useLayoutEffect(() => {
    const abort = new AbortController();
    const { signal } = abort;
    const saved = cache.current?.key === key ? cache.current : null;
    if (branch.current && (branch.current.generation !== generation || (branch.current.catalog.selected?.ref ?? null) !== ref)) {
      branch.current = null;
    }
    if (branch.current?.stale) return;
    const results: Results = { ...saved?.results };
    if (selected) delete results.notice;
    const append = saved && saved.more !== more;
    const target = results.diff?.target;
    if (!append || !target || !selected || target.path !== selected.path ||
        (target.source === 'commit' ? !('sha' in selected) || target.sha !== selected.sha
          : !('group' in selected) || target.group !== selected.group)) delete results.diff;
    if (!selected || !('sha' in selected) || selected.sha !== results.detail?.sha) delete results.detail;
    const publish = (state: Load) => { if (!signal.aborted) setLoad(state); };
    const last = branch.current?.last;
    const pending = () => publish({ ...(last && last.selected === selected ? last.results : results), pending: true });
    pending();
    const finish = () => {
      // 查询缓存可分步更新；分支失效时只能恢复同一代次最后完整展示的结果。
      if (scope === 'history' && branch.current) branch.current.last = { results, selected: scene.history.selected };
      publish({ ...results, pending: false });
    };
    const clearSelection = () => {
      // 清空选择会重新加载同一份清单，提示随清单保留到重新选择或刷新。
      results.notice = scope === 'work' ? '所选改动已不存在。' : '当前历史中已无法查看所选提交。';
      cache.current = { key, results, more };
      latest.current(s => ({ ...s, [scope]: { ...s[scope], selected: null } }));
    };
    const run = async () => {
      const save = () => {
        signal.throwIfAborted();
        cache.current = { key, results: { ...results }, more };
        pending();
      };
      if (scope === 'work') {
        results.work ??= await sessionGit.work(id, { root }, signal);
        save();
        if (selected && 'group' in selected) {
          if (!results.work.rows.some(row => row.group === selected.group && row.file.path === selected.path)) {
            if (results.work.coverage === 'complete') clearSelection();
            else publish({ ...results, pending: false, notice: '清单不完整，暂时未找到所选文件。' });
            return;
          }
          results.diff = await sessionGit.diff(id, { root, source: 'work', ...selected }, signal);
        }
      } else {
        if (!branch.current) {
          const catalog = await sessionGit.branches(id, { root, query: '', ...(ref && { ref }) }, signal);
          signal.throwIfAborted();
          branch.current = { generation, catalog };
          if (!ref && catalog.selected) {
            const name = catalog.selected.ref;
            latest.current(s => ({ ...s, history: { ...s.history, ref: name } }));
            return;
          }
        }
        results.catalog = branch.current.catalog;
        const pin = snapshot(results.catalog, newOnly);
        if (pin) {
          const previous = results.history;
          if (append && previous?.next.kind === 'more') {
            const page = await sessionGit.history(id, { root, query, ...pin, offset: previous.next.offset, limit: 30 }, signal);
            results.history = { ...previous, next: page.next, commits: [...previous.commits, ...page.commits] };
          } else results.history ??= await sessionGit.history(id, { root, query, ...pin, offset: 0, limit: 30 }, signal);
          save();
          if (selected && 'sha' in selected) {
            const { sha, path } = selected;
            results.detail ??= await sessionGit.commit(id, { root, ...pin, sha }, signal);
            save();
            if (path && !results.diff) results.diff = await sessionGit.diff(id, { root, source: 'commit', ...pin, sha, path }, signal);
          }
        }
      }
      save(); finish();
    };
    let timer = 0;
    const start = (retry: boolean) => void run().catch(error => {
      if (signal.aborted) return;
      if (retry && error instanceof GitRequestError && error.code === 'BUSY') { timer = window.setTimeout(() => start(false), 150); return; }
      if (error instanceof GitRequestError) {
        if (error.code === 'STALE') {
          if (scope === 'history') {
            if (branch.current) branch.current.stale = true;
            if (last && last.selected !== selected) {
              latest.current(s => ({ ...s, history: { ...s.history, selected: last.selected } }));
            }
            publish({ ...(last?.results ?? results), pending: false, stale: true });
            return;
          }
          if (saved && selected) { setRefresh(n => n + 1); return; }
        }
        if (error.code === 'SELECTION_MISSING') {
          delete results.detail;
          if (results.history?.pin.mode !== 'new') return clearSelection();
          finish();
          return;
        }
      }
      cache.current = null;
      publish({ ...results, pending: false, error: error instanceof GitRequestError ? error.message : '无法读取仓库，请重试。' });
    });
    timer = window.setTimeout(() => start(true), !saved && query ? 250 : 0);
    return () => { window.clearTimeout(timer); abort.abort(); };
  }, [key, generation, id, root, scope, query, selected, more, ref, newOnly]);

  useLayoutEffect(() => {
    if (scope !== 'history') setFilter(null);
    setOptions(undefined); setPickerError('');
    if (filter === null || scope !== 'history' || load.pending) return;
    const abort = new AbortController();
    const { signal } = abort;
    const search = async (retry: boolean) => {
      const active = branch.current;
      try {
        const name = active?.catalog.selected?.ref;
        const catalog = await sessionGit.branches(id, { root, query: filter, ...(name && { ref: name }) }, signal);
        if (signal.aborted) return;
        setOptions(catalog);
        if (active && JSON.stringify(snapshot(active.catalog, newOnly)) !== JSON.stringify(snapshot(catalog, newOnly))) {
          active.stale = true;
          setLoad(s => ({ ...s, stale: true }));
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof GitRequestError && error.code === 'BUSY' && retry) {
          timer = window.setTimeout(() => void search(false), 150);
        } else if (active && error instanceof GitRequestError && error.code === 'REF_MISSING') {
          active.stale = true;
          setLoad(s => ({ ...s, stale: true }));
          setPickerError(error.message);
        } else setPickerError(error instanceof GitRequestError ? error.message : '无法读取分支。');
      }
    };
    let timer = window.setTimeout(() => void search(true), filter ? 250 : 0);
    return () => { window.clearTimeout(timer); abort.abort(); };
  }, [generation, id, root, scope, filter, load.pending, newOnly]);

  const choose = (catalog: GitBranches, target: GitBranches['selected']) => {
    setFilter(null);
    const name = target?.ref ?? null;
    if (name === ref && branch.current) return;
    cache.current = null;
    branch.current = { generation, catalog: { ...catalog, selected: target } };
    update(s => ({ ...s, history: switchBranch(s.history, name) }));
  };
  return { ...load, filter, setFilter, options, pickerError, choose,
    refresh: () => setRefresh(n => n + 1), more: () => setMore(n => n + 1) };
}

import { useLayoutEffect, useRef, useState } from 'react';
import type { GitDetail, GitDiff, GitHistory, GitWork } from '@multivac/contracts';
import { GitRequestError, sessionGit } from '../../data/session-git-api.js';
import type { GitScene } from './git-scene.js';

type Results = { work?: GitWork; history?: GitHistory; detail?: GitDetail; diff?: GitDiff; notice?: string };
type Load = Results & { pending: boolean; error?: string };
export type UpdateGit = (change: (scene: GitScene) => GitScene) => void;

export function useSessionGit(id: string, root: string, scene: GitScene, update: UpdateGit) {
  const [load, setLoad] = useState<Load>({ pending: true });
  const [refresh, setRefresh] = useState(0);
  const [more, setMore] = useState(0);
  const cache = useRef<{ key: string; results: Results; more: number } | null>(null);
  const { scope } = scene;
  const query = scope === 'history' ? scene.history.query : '';
  const selected = scene[scope].selected;
  const key = JSON.stringify([id, root, scope, query, refresh]);
  const latest = useRef(update); latest.current = update;
  useLayoutEffect(() => {
    const abort = new AbortController();
    const { signal } = abort;
    const saved = cache.current?.key === key ? cache.current : null;
    const results: Results = { ...saved?.results };
    if (selected) delete results.notice;
    const append = saved && saved.more !== more;
    if (!append || results.diff?.file.path !== selected?.path) delete results.diff;
    if (!selected || !('sha' in selected) || selected.sha !== results.detail?.sha) delete results.detail;
    const publish = (state: Load) => { if (!signal.aborted) setLoad(state); };
    publish({ ...results, pending: true });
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
        publish({ ...results, pending: true });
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
        const previous = results.history;
        if (append && previous?.kind === 'page' && previous.next.kind === 'more') {
          const page = await sessionGit.history(id, { root, query, head: previous.head.sha, offset: previous.next.offset, limit: 30 }, signal);
          if (page.kind === 'page') results.history = { ...page, commits: [...previous.commits, ...page.commits] };
        } else results.history ??= await sessionGit.history(id, { root, query, offset: 0, limit: 30 }, signal);
        save();
        if (results.history?.kind === 'empty' && selected) return clearSelection();
        if (results.history?.kind === 'page' && selected && 'sha' in selected) {
          const head = results.history.head.sha, { sha, path } = selected;
          results.detail ??= await sessionGit.commit(id, { root, head, sha }, signal);
          save();
          if (path && !results.diff) results.diff = await sessionGit.diff(id, { root, source: 'commit', head, sha, path }, signal);
        }
      }
      save(); publish({ ...results, pending: false });
    };
    let timer = 0;
    const start = (retry: boolean) => void run().catch(error => {
      if (signal.aborted) return;
      if (retry && error instanceof GitRequestError && error.code === 'BUSY') { timer = window.setTimeout(() => start(false), 150); return; }
      if (error instanceof GitRequestError && error.code === 'STALE') {
        if (append || (saved && selected)) { setRefresh(n => n + 1); return; }
        if (selected && results.history && !results.detail) return clearSelection();
      }
      cache.current = null;
      publish({ pending: false, error: error instanceof GitRequestError ? error.message : '无法读取仓库，请重试。' });
    });
    timer = window.setTimeout(() => start(true), !saved && query ? 250 : 0);
    return () => { window.clearTimeout(timer); abort.abort(); };
  }, [key, id, root, scope, query, selected, more]);
  return { ...load, refresh: () => setRefresh(n => n + 1), more: () => setMore(n => n + 1) };
}

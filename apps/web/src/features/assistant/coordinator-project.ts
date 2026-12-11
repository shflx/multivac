import { useCallback, useEffect, useRef, useState } from 'react';
import { Check } from 'typebox/value';
import {
  AssistantApiErrorResponseSchema, COORDINATOR_PROJECT_PATH, CoordinatorProjectStateSchema,
  type CoordinatorProjectState, type SetCoordinatorProject,
} from '@multivac/contracts';
import { newCommandId } from '../../data/command-id.js';
import { useGlobalEvents } from '../events/global-events-provider.js';

async function requestAssociation(signal: AbortSignal, command?: SetCoordinatorProject): Promise<CoordinatorProjectState> {
  const response = await fetch(COORDINATOR_PROJECT_PATH, command ? {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(command), signal,
  } : { signal });
  const body: unknown = await response.json();
  if (!response.ok) {
    if (response.status < 500 && Check(AssistantApiErrorResponseSchema, body)) throw new Error(body.error.message);
    throw new Error(command ? '关联更改结果未确认，正在重新读取服务端状态。' : '无法读取关联项目。');
  }
  if (!Check(CoordinatorProjectStateSchema, body)) throw new Error('服务端返回的关联状态无效。');
  return body;
}

export function useCoordinatorProject(enabled: boolean) {
  const events = useGlobalEvents();
  const [state, setState] = useState<CoordinatorProjectState>();
  const [readError, setReadError] = useState('');
  const [changeError, setChangeError] = useState('');
  const [pending, setPending] = useState(false);
  const read = useRef<AbortController | null>(null);
  const write = useRef<AbortController | null>(null);

  const refresh = useCallback(() => {
    read.current?.abort();
    const request = new AbortController();
    read.current = request;
    void requestAssociation(request.signal).then(next => {
      if (request.signal.aborted) return;
      setState(current => !current || next.revision >= current.revision ? next : current);
      setReadError('');
    }, () => {
      if (!request.signal.aborted) setReadError('无法读取关联项目，请重试。');
    });
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const release = events.subscribeWorkbench(event => {
      if (event.type === 'workbench.connected' || event.type === 'coordinator-project.changed') refresh();
    });
    refresh();
    return () => { release(); read.current?.abort(); write.current?.abort(); write.current = null; };
  }, [enabled, events, refresh]);

  async function select(projectId: string | null): Promise<boolean> {
    if (write.current || !state) return false;
    if (projectId === (state.project?.projectId ?? null)) return true;
    const request = new AbortController();
    write.current = request;
    setChangeError('');
    setPending(true);
    try {
      const next = await requestAssociation(request.signal, { projectId, commandId: newCommandId(), revision: state.revision });
      if (request.signal.aborted) return false;
      setState(current => !current || next.revision > current.revision ? next : current);
      return true;
    } catch (error) {
      if (!request.signal.aborted) {
        const message = error instanceof Error ? error.message : '关联更改结果未确认。';
        setChangeError(error instanceof TypeError || error instanceof SyntaxError ? '关联更改结果未确认，请核对当前关联。' : message);
        refresh();
      }
      return false;
    } finally {
      if (write.current === request) { write.current = null; setPending(false); }
    }
  }

  return { state, pending, readError, changeError, refresh, select };
}

export type CoordinatorProject = ReturnType<typeof useCoordinatorProject>;

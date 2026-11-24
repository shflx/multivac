import { NotesApiError } from '../../data/notes-api.js';

export async function analysisRequest<T>(path = '', method = 'GET', input?: unknown): Promise<T> {
  const response = await fetch(`/api/analysis${path}`, {
    method,
    ...(input === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) }),
  });
  const value = await response.json();
  if (!response.ok) throw new NotesApiError(value?.error?.message ?? '分析本请求失败。', response.status);
  return value as T;
}

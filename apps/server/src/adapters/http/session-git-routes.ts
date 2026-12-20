import type { IncomingMessage, ServerResponse } from 'node:http';
import { Check } from 'typebox/value';
import { GIT_ERRORS, GitBranchesSchema, GitBranchQuerySchema, GitCommitSchema, GitDetailSchema, GitDiffSchema, GitHistorySchema, GitPageSchema, GitRootSchema, GitSelectionSchema, GitWorkSchema, type SessionGit } from '@multivac/contracts';
import { BrowserGitError } from '../../application/controlled-git-channel.js';
import { fail, GitQueryError } from '../../application/session-git-diff.js';
import type { RequestAccess } from './remote-access.js';

export function createSessionGitRequestHandler(service: SessionGit) {
  return async (request: IncomingMessage, response: ServerResponse, access?: RequestAccess): Promise<boolean> => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const match = /^\/api\/sessions\/([^/]+)\/git\/(branches|work|history|commit|diff)$/u.exec(url.pathname);
    if (!match?.[1]) return false;
    const controller = new AbortController();
    const abort = () => controller.abort();
    response.once('close', abort);
    request.once('aborted', abort);
    let status = 200, json: string;
    try {
      if (access?.kind !== 'local' || !access.authenticated) fail('LOCAL_ONLY');
      if (request.method !== 'GET') fail('METHOD_NOT_ALLOWED');
      if (Buffer.byteLength(request.url ?? '') > 16384) fail('LIMIT');
      let id: string;
      try { id = decodeURIComponent(match[1]); decodeURIComponent(url.search); } catch { return fail('INVALID_REQUEST'); }
      const input: Record<string, unknown> = Object.create(null);
      for (const [key, value] of url.searchParams) {
        if (key in input) fail('INVALID_REQUEST');
        if (key === 'limit' || key === 'offset') {
          if (!/^(0|[1-9]\d*)$/u.test(value)) fail('INVALID_REQUEST');
          input[key] = Number(value);
        } else input[key] = value;
      }
      const { signal } = controller;
      const read = async () => {
        switch (match[2]) {
          case 'branches': if (Check(GitBranchQuerySchema, input)) return [GitBranchesSchema, await service.branches(id, input, signal)] as const; break;
          case 'work': if (Check(GitRootSchema, input)) return [GitWorkSchema, await service.work(id, input, signal)] as const; break;
          case 'history': if (Check(GitPageSchema, input)) return [GitHistorySchema, await service.history(id, input, signal)] as const; break;
          case 'commit': if (Check(GitCommitSchema, input)) return [GitDetailSchema, await service.commit(id, input, signal)] as const; break;
          case 'diff': if (Check(GitSelectionSchema, input)) return [GitDiffSchema, await service.diff(id, input, signal)] as const; break;
        }
        return fail('INVALID_REQUEST');
      };
      const [schema, result] = await read();
      if (!Check(schema, result)) fail();
      json = JSON.stringify(result);
      if (Buffer.byteLength(json) > 1024 * 1024) fail('LIMIT');
    } catch (error) {
      const code = error instanceof GitQueryError ? error.code : error instanceof BrowserGitError ? error.reason : 'READ_FAILED';
      const [http, message] = GIT_ERRORS[code];
      status = http; json = JSON.stringify({ error: { code, message } });
    } finally {
      response.off('close', abort); request.off('aborted', abort);
    }
    if (!controller.signal.aborted && !response.destroyed && !response.writableEnded) {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(json);
    }
    return true;
  };
}

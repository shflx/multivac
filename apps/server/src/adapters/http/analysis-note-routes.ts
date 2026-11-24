import type { AnalysisNotes } from '../../modules/analysis/analysis-notes.js';
import { AnalysisError } from '../../modules/analysis/analysis-store.js';
import { analysisInput, analysisResponse, type AnalysisSubroute } from './analysis-routes.js';

export function analysisNoteRoutes(notes: AnalysisNotes): AnalysisSubroute {
  return async (request, response, id, path, url) => {
    if (path === '/notes' && request.method === 'POST') analysisResponse(response, notes.create(id, await analysisInput(request)), 201);
    else if (path === '/notes/order' && request.method === 'PUT') analysisResponse(response, notes.sort(id, (await analysisInput(request)).ids));
    else {
      const match = /^\/notes\/([a-f0-9-]+)(?:\/(export|versions)(?:\/([1-9]\d*))?)?$/u.exec(path);
      if (!match) return false;
      const note = match[1]!;
      if (!match[2] && request.method === 'GET') analysisResponse(response, notes.get(id, note));
      else if (!match[2] && request.method === 'PUT') analysisResponse(response, notes.update(id, note, await analysisInput(request)));
      else if (!match[2] && request.method === 'DELETE') analysisResponse(response, notes.remove(id, note, (await analysisInput(request)).expectedRevision));
      else if (match[2] === 'export' && !match[3] && request.method === 'POST') analysisResponse(response, notes.export(id, note, await analysisInput(request)), 201);
      else if (match[2] === 'versions' && request.method === 'GET') {
        if (match[3]) analysisResponse(response, notes.get(id, note, Number(match[3])));
        else {
          const before = url.searchParams.get('before');
          if (before !== null && (!/^[1-9]\d*$/u.test(before) || !Number.isSafeInteger(Number(before)))) throw new AnalysisError('版本游标无效。');
          analysisResponse(response, notes.versions(id, note, before === null ? undefined : Number(before)));
        }
      } else return false;
    }
    return true;
  };
}

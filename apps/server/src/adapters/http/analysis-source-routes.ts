import type { WebSettingsService } from '../../application/web-settings-service.js';
import { ANALYSIS_UPLOAD_LIMIT, type AnalysisSources } from '../../modules/analysis/analysis-sources.js';
import { analysisInput, analysisResponse, type AnalysisSubroute } from './analysis-routes.js';

export function analysisSourceRoutes(sources: AnalysisSources, web: WebSettingsService): AnalysisSubroute {
  return async (request, response, id, path, url) => {
    if (path === '/sources/options' && request.method === 'GET') {
      const settings = await web.get();
      analysisResponse(response, { projects: sources.projects.listResources(id), web: settings.enabled && settings.configured });
    } else if (path === '/sources' && request.method === 'POST') {
      const input = await analysisInput(request, Math.ceil(ANALYSIS_UPLOAD_LIMIT / 3) * 4 + 4096);
      const abort = new AbortController();
      const cancel = () => abort.abort();
      response.once('close', cancel);
      try { analysisResponse(response, await sources.add(id, input, abort.signal), 201); }
      finally { response.off('close', cancel); }
    } else {
      const match = /^\/sources\/([a-f0-9-]+)(?:\/(content|file))?$/u.exec(path);
      if (!match) return false;
      const source = match[1]!;
      if (!match[2] && request.method === 'PUT') analysisResponse(response, sources.update(id, source, await analysisInput(request)));
      else if (!match[2] && request.method === 'DELETE') analysisResponse(response, sources.remove(id, source));
      else if (match[2] === 'content' && request.method === 'GET') analysisResponse(response, await sources.read(id, source, Number(url.searchParams.get('page') ?? '1')));
      else if (match[2] === 'file' && request.method === 'GET') {
        const { bytes, mediaType } = sources.binary(id, source);
        response.writeHead(200, { 'content-type': mediaType, 'content-length': bytes.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        response.end(bytes);
      } else return false;
    }
    return true;
  };
}

import type { AnalysisConversation } from '../../modules/analysis/analysis-conversation.js';
import { analysisInput, analysisResponse, type AnalysisSubroute } from './analysis-routes.js';

export function analysisConversationRoutes(conversation: AnalysisConversation): AnalysisSubroute {
  return async (request, response, id, path) => {
    if (path === '/conversation' && request.method === 'GET') analysisResponse(response, conversation.get(id));
    else if (path === '/conversation/events' && request.method === 'GET') {
      response.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      const push = () => {
        if (response.writableEnded) return;
        try { response.write(`data: ${JSON.stringify(conversation.get(id))}\n\n`); }
        catch { cleanup(); }
      };
      const unsubscribe = conversation.subscribe(id, push);
      const keepalive = setInterval(() => { if (!response.writableEnded) response.write(': keepalive\n\n'); }, 20_000);
      const cleanup = () => {
        unsubscribe();
        clearInterval(keepalive);
        if (!response.writableEnded) response.end();
      };
      request.on('close', cleanup);
      push();
    } else if (path === '/conversation' && request.method === 'POST') analysisResponse(response, conversation.start(id, await analysisInput(request)), 202);
    else if (path === '/conversation/cancel' && request.method === 'POST') analysisResponse(response, await conversation.cancel(id));
    else if (path === '/conversation/models' && request.method === 'GET') analysisResponse(response, await conversation.models());
    else return false;
    return true;
  };
}

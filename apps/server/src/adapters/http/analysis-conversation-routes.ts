import type { AnalysisConversation } from '../../modules/analysis/analysis-conversation.js';
import { analysisInput, analysisResponse, type AnalysisSubroute } from './analysis-routes.js';

export function analysisConversationRoutes(conversation: AnalysisConversation): AnalysisSubroute {
  return async (request, response, id, path) => {
    if (path === '/conversation' && request.method === 'GET') analysisResponse(response, conversation.get(id));
    else if (path === '/conversation' && request.method === 'POST') analysisResponse(response, conversation.start(id, await analysisInput(request)), 202);
    else if (path === '/conversation/cancel' && request.method === 'POST') analysisResponse(response, await conversation.cancel(id));
    else if (path === '/conversation/models' && request.method === 'GET') analysisResponse(response, await conversation.models());
    else return false;
    return true;
  };
}

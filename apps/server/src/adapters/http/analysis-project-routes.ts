import type { AnalysisProjects } from '../../modules/analysis/analysis-projects.js';
import { analysisInput, analysisResponse, type AnalysisSubroute } from './analysis-routes.js';

export function analysisProjectRoutes(projects: AnalysisProjects): AnalysisSubroute {
  return async (request, response, id, path) => {
    if (path !== '/projects') return false;
    if (request.method === 'GET') analysisResponse(response, projects.list());
    else if (request.method === 'PUT') analysisResponse(response, projects.link(id, (await analysisInput(request)).projectIds));
    else return false;
    return true;
  };
}

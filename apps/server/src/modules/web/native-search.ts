import type { WebSettings } from '@multivac/contracts';

type Eligibility = 'internal' | 'not-granted' | 'local-only' | 'responses-opt-in';
type PublicFlags = Pick<WebSettings, 'enabled' | 'configured'>;
type SearchRoute =
  | { kind: 'none'; reason: 'internal' | 'not-granted' | 'disabled' | 'unconfigured' }
  | { kind: 'standalone' }
  | { kind: 'native'; adapter: 'openai-responses' };

export function routeSearch(eligibility: Eligibility, settings: PublicFlags): SearchRoute {
  if (eligibility === 'internal' || eligibility === 'not-granted') return { kind: 'none', reason: eligibility };
  if (!settings.enabled) return { kind: 'none', reason: 'disabled' };
  if (eligibility === 'responses-opt-in') return { kind: 'native', adapter: 'openai-responses' };
  return settings.configured ? { kind: 'standalone' } : { kind: 'none', reason: 'unconfigured' };
}

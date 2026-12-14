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

const requestPrefix = 'native-web:';
export type RequestId = `${typeof requestPrefix}${string}`;
export function isNativeSearchRequest(marker: string): marker is RequestId {
  return marker.startsWith(requestPrefix);
}

export interface NativeSearchHost {
  flags(): Promise<PublicFlags>;
  acquire(sessionId: string, id: RequestId, parent: AbortSignal): SearchLease;
}
export interface SearchLease {
  readonly signal: AbortSignal;
  check(): number;
  settle(publicBytes: number): void;
}
export type SearchActivity =
  | { phase: 'started'; id: RequestId }
  | { phase: 'ended'; id: RequestId; outcome: 'completed'; result: import('@multivac/contracts').AssistantToolResult }
  | { phase: 'ended'; id: RequestId; outcome: 'failed' | 'aborted' | 'unknown' };

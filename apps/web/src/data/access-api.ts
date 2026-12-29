import { AccessIdentitySchema, type AccessIdentity } from '@multivac/contracts';
import { Check } from 'typebox/value';

export class AccessIdentityError extends Error {
  constructor(readonly status: number) { super('远程入口不可用，请检查外部访问配置和访问地址。'); }
}

export async function readAccessIdentity(signal?: AbortSignal): Promise<AccessIdentity> {
  const response = await fetch('/api/access', { cache: 'no-store', ...(signal ? { signal } : {}) });
  if (!response.ok) throw new AccessIdentityError(response.status);
  const value: unknown = await response.json();
  if (!Check(AccessIdentitySchema, value)) throw new Error('访问身份响应无效。');
  return value;
}

/** 只有登录失效才重新核对身份；403 是业务拒绝，由发起处展示，不能引发循环换票。 */
export function notifyAccessFailure(response: Response): void {
  if (response.status === 401) window.dispatchEvent(new Event('multivac.access-check'));
}

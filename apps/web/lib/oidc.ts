import { apiRequest } from './api';

export type OidcConfig = { enabled: false } | { enabled: true; displayName: string };

export function loadOidcConfig() {
  return apiRequest<OidcConfig>('/api/v1/auth/oidc/config', { skipRefresh: true });
}

export async function beginOidc(password?: string) {
  const { url } = await apiRequest<{ url: string }>(password === undefined ? '/api/v1/auth/oidc/start' : '/api/v1/auth/oidc/link', {
    method: 'POST', body: JSON.stringify(password === undefined ? {} : { password }), skipRefresh: true,
  });
  window.location.assign(url);
}

import { Injectable } from '@nestjs/common';
import { isEmail } from 'class-validator';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { AppException } from '../common/app.exception';
import type { OidcConfig } from '../config/env';

const ALGORITHMS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512'];
const TIMEOUT_MS = 5000;

export interface OidcIdentityClaims {
  issuer: string;
  subject: string;
  email: string;
}

interface ProviderMetadata {
  authorizationUrl: URL;
  tokenUrl: URL;
  jwks: ReturnType<typeof createRemoteJWKSet>;
  useBasicAuth: boolean;
}

function endpoint(value: unknown, issuer: string, allowQuery = false): URL {
  if (typeof value !== 'string') throw new Error('Missing provider endpoint');
  const url = new URL(value);
  const issuerUrl = new URL(issuer);
  if (
    url.username || url.password || url.hash || (!allowQuery && url.search) ||
    (url.protocol !== 'https:' && (issuerUrl.protocol !== 'http:' || url.origin !== issuerUrl.origin))
  ) throw new Error('Invalid provider endpoint');
  return url;
}

async function providerJson(url: URL, options?: RequestInit): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    ...options,
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error('Provider request failed');
  const body: unknown = await response.json();
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid provider response');
  return body as Record<string, unknown>;
}

function formEncode(value: string): string {
  return new URLSearchParams({ v: value }).toString().slice(2);
}

@Injectable()
export class OidcProvider {
  private cached?: Promise<ProviderMetadata>;

  async authorizationUrl(config: OidcConfig, state: string, nonce: string, challenge: string): Promise<string> {
    const provider = await this.metadata(config);
    const url = new URL(provider.authorizationUrl);
    const params = {
      response_type: 'code', response_mode: 'query', client_id: config.clientId,
      redirect_uri: config.redirectUrl, scope: config.scopes, state, nonce,
      code_challenge: challenge, code_challenge_method: 'S256',
    };
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return url.href;
  }

  async exchange(config: OidcConfig, code: string, verifier: string, nonce: string): Promise<OidcIdentityClaims> {
    const provider = await this.metadata(config);
    let identity: OidcIdentityClaims;
    try {
      const body = new URLSearchParams({
        grant_type: 'authorization_code', code, redirect_uri: config.redirectUrl, code_verifier: verifier,
      });
      const headers = new Headers({ accept: 'application/json' });
      if (provider.useBasicAuth) {
        const credentials = `${formEncode(config.clientId)}:${formEncode(config.clientSecret)}`;
        headers.set('authorization', `Basic ${Buffer.from(credentials).toString('base64')}`);
      } else {
        body.set('client_id', config.clientId);
        body.set('client_secret', config.clientSecret);
      }
      const { id_token: token } = await providerJson(provider.tokenUrl, { method: 'POST', body, headers });
      if (typeof token !== 'string' || token.length > 16384) throw new Error('Invalid ID token');
      const { payload } = await jwtVerify(token, provider.jwks, {
        algorithms: ALGORITHMS, issuer: config.issuer, audience: config.clientId,
        clockTolerance: 30, maxTokenAge: '5 min',
        requiredClaims: ['iss', 'aud', 'sub', 'exp', 'iat', 'nonce'],
      });
      if (
        (payload.azp !== undefined && payload.azp !== config.clientId) ||
        (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== config.clientId) ||
        payload.nonce !== nonce || typeof payload.sub !== 'string' || !/^[!-~]{1,255}$/.test(payload.sub) ||
        typeof payload.email !== 'string' || payload.email.length > 254 || !isEmail(payload.email) ||
        payload.email_verified !== true
      ) throw new Error('Invalid identity claims');
      identity = { issuer: config.issuer, subject: payload.sub, email: payload.email.toLowerCase() };
    } catch {
      throw AppException.unauthorized('OIDC_INVALID_IDENTITY', 'The provider could not verify your sign-in.');
    }
    const domain = identity.email.slice(identity.email.lastIndexOf('@') + 1);
    if (config.allowedEmailDomains.length && !config.allowedEmailDomains.includes(domain)) {
      throw AppException.forbidden('OIDC_EMAIL_DOMAIN', 'Your provider email domain is not allowed.');
    }
    return identity;
  }

  private metadata(config: OidcConfig): Promise<ProviderMetadata> {
    this.cached ??= this.discover(config).catch(() => {
      this.cached = undefined;
      throw AppException.badGateway('OIDC_PROVIDER_UNAVAILABLE', 'The sign-in provider is unavailable. Try again later.');
    });
    return this.cached;
  }

  private async discover(config: OidcConfig): Promise<ProviderMetadata> {
    const discovery = new URL(config.issuer.replace(/\/$/, '') + '/.well-known/openid-configuration');
    const document = await providerJson(discovery);
    if (document.issuer !== config.issuer) throw new Error('Unexpected issuer');
    const methods = document.token_endpoint_auth_methods_supported ?? ['client_secret_basic'];
    if (!Array.isArray(methods) || (!methods.includes('client_secret_basic') && !methods.includes('client_secret_post'))) {
      throw new Error('Provider does not support client secret authentication');
    }
    if (document.code_challenge_methods_supported !== undefined &&
      (!Array.isArray(document.code_challenge_methods_supported) || !document.code_challenge_methods_supported.includes('S256'))) {
      throw new Error('Provider does not support S256');
    }
    return {
      authorizationUrl: endpoint(document.authorization_endpoint, config.issuer, true),
      tokenUrl: endpoint(document.token_endpoint, config.issuer, true),
      jwks: createRemoteJWKSet(endpoint(document.jwks_uri, config.issuer), {
        timeoutDuration: TIMEOUT_MS, cooldownDuration: 5000, cacheMaxAge: 10 * 60 * 1000,
      }),
      useBasicAuth: methods.includes('client_secret_basic'),
    };
  }
}

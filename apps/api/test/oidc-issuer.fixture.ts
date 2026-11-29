import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';

export async function startTestIssuer() {
  const initialKey = await generateKeyPair('RS256');
  let signingKey = initialKey;
  let kid = 'initial';
  let requests = 0;
  let lastTokenRequest: URLSearchParams | undefined;
  let expectedTokenRequest: { code: string; challenge: string; redirectUrl: string } | undefined;
  let token = '';
  let issuer = '';
  let discoveredIssuer: string | undefined;
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/realm/.well-known/openid-configuration') {
      res.end(JSON.stringify({
        issuer: discoveredIssuer ?? issuer,
        authorization_endpoint: issuer + '/authorize',
        token_endpoint: issuer + '/token',
        jwks_uri: issuer + '/jwks',
        code_challenge_methods_supported: ['S256'],
      }));
    } else if (req.url === '/realm/jwks') {
      requests++;
      res.end(JSON.stringify({
        keys: [{ ...await exportJWK(signingKey.publicKey), kid, alg: 'RS256', use: 'sig' }],
      }));
    } else if (req.url === '/realm/token' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += String(chunk);
      lastTokenRequest = new URLSearchParams(body);
      const verifier = lastTokenRequest.get('code_verifier') ?? '';
      if (
        req.headers.authorization !== 'Basic ' + Buffer.from('test-client:test-secret').toString('base64') ||
        (expectedTokenRequest && (
          lastTokenRequest.get('code') !== expectedTokenRequest.code ||
          createHash('sha256').update(verifier).digest('base64url') !== expectedTokenRequest.challenge ||
          lastTokenRequest.get('redirect_uri') !== expectedTokenRequest.redirectUrl ||
          lastTokenRequest.get('grant_type') !== 'authorization_code'
        ))
      ) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: 'invalid_grant' }));
        return;
      }
      res.end(JSON.stringify({ id_token: token, access_token: 'provider-access-token' }));
    } else {
      res.statusCode = 404;
      res.end('{}');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No test issuer port');
  issuer = `http://127.0.0.1:${address.port}/realm`;

  function claims(overrides?: JWTPayload): JWTPayload {
    const now = Math.floor(Date.now() / 1000);
    return {
      iss: issuer, sub: 'linked-subject', aud: 'test-client', nonce: 'expected-nonce',
      iat: now, exp: now + 180, email: 'user@acme.test', email_verified: true, ...overrides,
    };
  }

  return {
    issuer,
    claims,
    setDiscoveredIssuer: (value: string) => { discoveredIssuer = value; },
    setToken: (value: string) => { token = value; },
    getJwksRequests: () => requests,
    getLastTokenRequest: () => lastTokenRequest,
    expectTokenRequest: (expected: typeof expectedTokenRequest) => { expectedTokenRequest = expected; },
    sign: async (payload: JWTPayload) => {
      token = await new SignJWT(payload).setProtectedHeader({ kid, alg: 'RS256' }).sign(signingKey.privateKey);
      return token;
    },
    rotate: async () => { signingKey = await generateKeyPair('RS256'); kid = 'rotated'; },
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

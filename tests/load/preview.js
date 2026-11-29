import http from 'k6/http';
import { check, fail } from 'k6';
import { scenario } from 'k6/execution';
import crypto from 'k6/crypto';

const baseUrl = __ENV.BASE_URL || 'http://nginx';
if (!/^http:\/\/(nginx|localhost|127\.0\.0\.1)(:\d+)?$/.test(baseUrl)) {
  throw new Error('Use a disposable preview stack at http://nginx or on loopback.');
}
const api = baseUrl + '/api/v1';
const residents = Array.from({ length: 10 }, (_, i) => `resident.a${i + 1}@societyos.dev`);
const simulatorToken = __ENV.SEED_SIMULATOR_TOKEN || 'sos_dev_demo_simulator_token_a_change_me_2026';
const verificationsPerClient = 20;
// The arrival executor can start an extra iteration at the duration boundary.
const verificationFixturesPerClient = verificationsPerClient + 2;

function arrival(exec, rate, timeUnit, preAllocatedVUs) {
  return { executor: 'constant-arrival-rate', exec, rate, timeUnit, duration: '1m', preAllocatedVUs };
}

export const options = {
  scenarios: {
    login: arrival('residentLogin', 1, '1s', 24),
    visitor_pass: arrival('visitorPass', 2, '1s', 32),
    guard: arrival('guardVerify', verificationsPerClient, '1m', 8),
    kiosk: arrival('kioskVerify', verificationsPerClient, '1m', 8),
    dashboard: arrival('residentDashboard', 6, '1s', 96),
  },
  thresholds: {
    'dropped_iterations': ['count==0'],
    ...Object.fromEntries(Object.entries({
      login: 1000, visitor_pass: 500, guard: 500, kiosk: 500, dashboard: 350,
    }).flatMap(([name, p95]) => [
      [`http_req_duration{scenario:${name}}`, [`p(95)<${p95}`]],
      [`http_req_failed{scenario:${name}}`, ['rate<0.01']],
      [`checks{scenario:${name}}`, ['rate>0.99']],
    ])),
  },
  // Avoid attaching UUIDs, query strings or other fixture data to k6 metric series.
  systemTags: ['status', 'method', 'name', 'scenario', 'check', 'expected_response', 'error_code'],
  summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max'],
};

function params(name, token) {
  return {
    headers: {
      'Content-Type': 'application/json',
      'X-Auth-Mode': 'bearer',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    tags: { name },
  };
}

function login(email, password) {
  return http.post(api + '/auth/login', JSON.stringify({ email, password }), params('auth_login'));
}

function expectFixture(response, status, name) {
  if (response.status !== status) fail(`Fixture ${name} returned HTTP ${response.status}; use a fresh seeded preview.`);
  return response.json();
}

function createPass(resident, gateId) {
  const now = Date.now();
  return http.post(api + '/visitor-passes', JSON.stringify({
    flatId: resident.flatId,
    visitor: { name: 'Preview load visitor' },
    category: 'FRIEND',
    validFrom: new Date(now - 1000).toISOString(),
    validUntil: new Date(now + 30 * 60_000).toISOString(),
    maxUses: 1,
    accessPointIds: [gateId],
  }), params('create_visitor_pass', resident.token));
}

export function setup() {
  const accounts = residents.map((email) => {
    const session = expectFixture(login(email, 'Society#2026'), 200, 'resident login');
    if (!session.accessToken) fail('Expected a plain resident bearer token.');
    const me = expectFixture(http.get(api + '/auth/me', params('auth_me', session.accessToken)), 200, 'resident profile');
    return { token: session.accessToken, flatId: me.flats[0].id };
  });
  const guard = expectFixture(login('guard.a@societyos.dev', 'GuardA#2026'), 200, 'guard login');
  if (!guard.accessToken) fail('Expected a seeded guard bearer token.');
  const accessPoints = expectFixture(http.get(
    api + `/flats/${accounts[0].flatId}/access-points`, params('flat_access_points', accounts[0].token),
  ), 200, 'gate discovery');
  const gate = accessPoints.find((item) => item.name === 'Main Vehicle Gate');
  if (!gate) fail('Seeded simulator gate is missing.');

  const credentials = Array.from({ length: 2 * verificationFixturesPerClient }, (_, index) => {
    const pass = expectFixture(createPass(accounts[index % accounts.length], gate.id), 201, 'verification pass');
    if (!pass.credentials?.qrToken) fail('Seeded verification passes must include a QR token.');
    return pass.credentials.qrToken;
  });
  return { accounts, guardToken: guard.accessToken, gateId: gate.id, credentials };
}

export function residentLogin() {
  const response = login(residents[scenario.iterationInTest % residents.length], 'Society#2026');
  check(response, { 'plain resident session issued': (res) => res.status === 200 && !!res.json('accessToken') });
}

export function visitorPass(data) {
  const account = data.accounts[scenario.iterationInTest % data.accounts.length];
  check(createPass(account, data.gateId), {
    'visitor pass created with credential': (res) => res.status === 201 && !!res.json('credentials.qrToken'),
  });
}

function requestId() {
  const hex = Array.from(new Uint8Array(crypto.randomBytes(16)), (n) => n.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20)}`;
}

export function guardVerify(data) {
  const response = http.post(api + '/access/manual-verify', JSON.stringify({
    accessPointId: data.gateId,
    credentialType: 'QR',
    credential: data.credentials[scenario.iterationInTest],
  }), params('guard_verify', data.guardToken));
  check(response, { 'guard authorized the pass': (res) => res.status === 200 && res.json('decision') === 'AUTHORIZED' });
}

export function kioskVerify(data) {
  const response = http.post(api + '/access/verify', JSON.stringify({
    accessPointId: data.gateId,
    credentialType: 'QR',
    credential: data.credentials[verificationFixturesPerClient + scenario.iterationInTest],
    requestId: requestId(),
  }), params('kiosk_verify', simulatorToken));
  check(response, {
    'kiosk authorized the pass and issued command': (res) =>
      res.status === 200 && res.json('decision') === 'AUTHORIZED' && !!res.json('commandId'),
  });
}

export function residentDashboard(data) {
  const account = data.accounts[scenario.iterationInTest % data.accounts.length];
  const responses = http.batch([
    ['GET', api + '/auth/me', null, params('auth_me', account.token)],
    ['GET', api + `/visitor-passes?flatId=${account.flatId}&limit=20`, null, params('list_visitor_passes', account.token)],
    ['GET', api + `/flats/${account.flatId}/access-points`, null, params('flat_access_points', account.token)],
  ]);
  check(responses[0], { 'dashboard profile loaded': (res) => res.status === 200 && !!res.json('user.id') });
  check(responses[1], { 'dashboard passes loaded': (res) => res.status === 200 && Array.isArray(res.json('items')) });
  check(responses[2], { 'dashboard access points loaded': (res) => res.status === 200 && Array.isArray(res.json()) });
}

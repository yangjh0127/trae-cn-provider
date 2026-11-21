#!/usr/bin/env node
// Offline test of both settings-page login flows.
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assert, assertEqual, installShims, load, mockFetch, recordingLogger, test } from './support.js';

installShims();

// src/env.js derives CRED_DIR from `TRAE_PROXY_CRED_DIR` (or os.homedir()), so
// this must happen before the plugin module — and therefore that one — loads.
// $HOME itself is left alone on purpose: `lib/llm.js` also uses it as the last
// fallback root for the host's own `@deepseek-ai/*` packages, and moving it
// would break this suite's module resolution.
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-login-'));
process.env.TRAE_PROXY_CRED_DIR = path.join(SCRATCH, '.trae-proxy');

const plugin = await load('lib/index.js');
const realFetch = globalThis.fetch;

const CRED_FILE = path.join(SCRATCH, '.trae-proxy', 'credentials.json');
const ENV = { ideVersion: '3.4.1', appVersionCode: 20260401, ideVersionCode: '20260401', source: 'test' };

function makeCtx() {
  const registered = [];
  const opened = [];
  const ctx = {
    logger: recordingLogger(),
    fiber: { entry: { options: { id: 'trae-cn' } } },
    effect(fn) {
      const disposer = fn();
      return typeof disposer === 'function' ? disposer : () => {};
    },
    get(name) {
      if (name === 'webServer') return { register: (route) => registered.push(route) };
      // Stubbed so `openBrowser()` cannot spawn the real system opener.
      if (name === 'openInApp') return { openUrl: (url) => opened.push(url) };
      return undefined;
    },
    llm: {
      registerConfigurableProviders: () => () => {},
      registerAdapter: () => Object.assign(() => {}, { replace: () => {} }),
    },
  };
  return { ctx, registered, opened };
}

for (const account of ['personal', 'enterprise']) {
  await test(account + ' settings login uses its own authorization and credential store', async () => {
    const { ctx, registered, opened } = makeCtx();
    const mock = mockFetch(() => { throw new Error('unexpected upstream call during login'); });
    plugin.apply(ctx, { credentialSource: 'oauth', mountOpenAIEndpoint: false, ...ENV });
    const server = http.createServer(registered[0].handler);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port + registered[0].path + '?account=' + account;
    const headers = { 'x-trae-settings': '1' };
    const enterprise = account === 'enterprise';
    const file = enterprise ? path.join(path.dirname(CRED_FILE), 'enterprise-credentials.json') : CRED_FILE;
    try {
      const unauthenticated = await realFetch(base + '&action=status');
      assertEqual(unauthenticated.status, 403, 'ordinary browser navigations cannot read settings');
      const start = await realFetch(base + '&action=login', { method: 'POST', headers });
      assertEqual(start.status, 202, 'settings route starts login');
      await realFetch(base + '&action=login', { method: 'POST', headers });

      // webLogin() starts its loopback listener synchronously, so the authorize
      // URL is available within a few ticks.
      for (let i = 0; i < 200 && !opened.length; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assertEqual(opened.length, 1, 'authorize URL handed to the opener');

      const authorize = new URL(opened[0]);
      assertEqual(authorize.host, enterprise ? 'console.enterprise.trae.cn' : 'www.trae.cn', 'authorize host');
      assertEqual(authorize.pathname, '/authorization', 'authorize path');
      assertEqual(authorize.searchParams.get('client_id'), 'ono9krqynydwx5', 'client id');
      assertEqual(authorize.searchParams.get('code_challenge_method'), 'S256', 'PKCE method');
      assert(authorize.searchParams.get('code_challenge'), 'PKCE challenge present');
      const callback = authorize.searchParams.get('auth_callback_url');
      assert(callback?.startsWith('http://127.0.0.1:'), `loopback callback, got ${callback}`);

      // Trae answers the callback by delivering credentials directly (measured):
      // there is no authorization code and therefore no exchange round trip.
      const jwt = {
        Token: 'fake-access-token-not-a-real-secret',
        RefreshToken: 'fake-refresh-token',
        TokenExpireAt: Date.now() + 3600_000,
        RefreshExpireAt: Date.now() + 86_400_000,
      };
      const userInfo = { UserInfo: { UserID: '429404416', Name: 'tester' } };
      const query = new URLSearchParams({
        scope: 'saas',
        host: enterprise ? 'https://console.enterprise.trae.cn' : 'https://api.trae.cn',
        userJwt: JSON.stringify(jwt),
        userInfo: JSON.stringify(userInfo),
        refreshToken: jwt.RefreshToken,
      });
      const response = await realFetch(`${callback}?${query}`);
      assertEqual(response.status, 200, 'synthetic callback accepted');

      let result;
      for (let i = 0; i < 100; i += 1) {
        result = await (await realFetch(base + '&action=status', { headers })).json();
        if (result.login !== 'pending') break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assertEqual(result.login, 'success', 'settings route reports success');
      assertEqual(result.signedIn, true, 'only the selected version becomes signed in');
      assert(!JSON.stringify(result).includes(jwt.Token), 'status does not expose credentials');
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (enterprise) {
        const personal = JSON.parse(fs.readFileSync(CRED_FILE, 'utf8'));
        assertEqual(personal.host, 'https://api.trae.cn', 'enterprise login preserves personal credentials');
      }
      assertEqual(saved.refreshToken, jwt.RefreshToken, 'refresh token persisted');
      assertEqual(saved.token, jwt.Token, 'access token persisted');
      assertEqual(saved.userId, '429404416', 'user id persisted');
      assert(JSON.stringify(saved).indexOf(SCRATCH) === -1, 'no scratch path leaked into the credential');

      // The callback query carries `userJwt` (Token + RefreshToken) and a bare
      // `refreshToken`; the debug log may keep the diagnostic shape, never the
      // secrets (dsh.so dynamic-audit finding, 0.1.6).
      const debugLog = fs.readFileSync(path.join(SCRATCH, '.trae-proxy', 'login-debug.log'), 'utf8');
      assert(debugLog.includes('userJwt=<redacted'), 'debug log keeps the callback key shape');
      assert(!debugLog.includes(jwt.Token), 'access token not written to the debug log');
      assert(!debugLog.includes(jwt.RefreshToken), 'refresh token not written to the debug log');
      assert(!debugLog.includes('UserInfo'), 'userInfo payload not written verbatim');
    } finally {
      server.close();
      mock.restore();
    }
  });
}

await test('redactSearch keeps key names and drops secret values', async () => {
  const { redactSearch } = await import('../src/trae-auth.js');
  const redacted = redactSearch('?scope=saas&userJwt=secret.jwt.value&refreshToken=abc123&state=a-b-c');
  assert(redacted.includes('scope=saas'), `non-secret value kept, got ${redacted}`);
  assert(redacted.includes('state=a-b-c'), `non-secret short value kept, got ${redacted}`);
  assert(redacted.includes('userJwt=<redacted 16>'), `jwt redacted with its length, got ${redacted}`);
  assert(redacted.includes('refreshToken=<redacted 6>'), `refresh token redacted, got ${redacted}`);
  assert(!redacted.includes('secret.jwt.value'), 'no jwt material survives');
  assertEqual(redactSearch(''), '', 'empty query stays empty');
});

await test('a tenant host falls back to the cloudide exchange endpoint on 404', async () => {
  // Measured on console.enterprise.trae.cn: the device-proof exchange endpoint
  // is absent there (404 with an HTML body) while the no-signature
  // `/cloudide/...` one works. Without the fallback, every refresh on an
  // enterprise account fails and the plugin dies when the token expires.
  const { refreshToken } = await load('src/trae-auth.js');
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });

  const mock = mockFetch((url) => {
    if (url.includes('/trae/api/v3/oauth/ExchangeToken')) return { body: 'Not Found', status: 404 };
    return {
      code: 0,
      Data: {
        Token: 'access-2',
        RefreshToken: 'refresh-2',
        TokenExpireAt: new Date(Date.now() + 3600_000).toISOString(),
      },
    };
  });

  try {
    const out = await refreshToken(
      {
        refreshToken: 'refresh-1',
        clientId: 'client-under-test',
        userId: '42',
        host: 'https://console.enterprise.trae.cn',
        privateKeyPem,
        deviceInfo: { DeviceID: 'device-1', MachineID: 'machine-1' },
      },
      ENV.ideVersion,
    );

    assertEqual(mock.calls.length, 2, 'both endpoints were attempted');
    assert(mock.calls[0].url.includes('/trae/api/v3/oauth/ExchangeToken'), 'the device-proof endpoint first');
    assert(mock.calls[1].url.includes('/cloudide/api/v3/trae/oauth/ExchangeToken'), 'then the cloudide endpoint');
    assert(mock.calls[1].url.startsWith('https://console.enterprise.trae.cn'), 'still the account\'s own host');
    assertEqual(out.token, 'access-2', 'the rotated access token is used');
    assertEqual(out.refreshToken, 'refresh-2', 'the refresh token rotated too');
  } finally {
    mock.restore();
  }
});

await test('a rejected device proof surfaces instead of silently downgrading', async () => {
  // Only a *missing* endpoint justifies the weaker no-signature flow. If the
  // server actively refuses the proof, that is an authentication failure and
  // must not be papered over by retrying without it.
  const { refreshToken } = await load('src/trae-auth.js');
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });

  const mock = mockFetch(() => ({ code: 40000, message: 'device proof rejected' }));

  try {
    let caught;
    try {
      await refreshToken(
        {
          refreshToken: 'refresh-1',
          clientId: 'client-under-test',
          host: 'https://api.trae.cn',
          privateKeyPem,
          deviceInfo: { DeviceID: 'device-1', MachineID: 'machine-1' },
        },
        ENV.ideVersion,
      );
    } catch (err) {
      caught = err;
    }
    assert(caught, 'the rejection surfaced as an error');
    assert(/40000/.test(caught.message), 'the upstream reason is preserved');
    assertEqual(mock.calls.length, 1, 'no fallback was attempted');
  } finally {
    mock.restore();
  }
});

// The scratch HOME must never be the real one, or this suite would clobber the
// operator's own login.
assert(SCRATCH !== os.userInfo().homedir || SCRATCH.startsWith(os.tmpdir()), 'scratch HOME is isolated');

console.log(process.exitCode ? 'smoke-login: FAILED' : 'smoke-login: PASSED');

#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CredentialStore } from '../lib/credentials.js';
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-credential-selection-'));
try {
  const file = path.join(scratch, 'credentials.json');
  const stored = { userId: 'same-account', host: 'https://console.enterprise.trae.cn', token: 'old', refreshToken: 'old-refresh', expiresAt: 100 };
  const newer = { ...stored, token: 'new', refreshToken: 'new-refresh', expiresAt: 200 };
  const store = new CredentialStore({ fallbackFile: file });
  store.key = 'test';
  store.ctx = { get: () => ({ readRecord: async () => ({ kind: 'grant', payload: stored }) }) };
  fs.writeFileSync(file, JSON.stringify(newer));
  assert.equal((await store.readOauth()).token, 'new', 'newer same-account file beats stale DSH record');
  assert.equal(store.lastSource, 'file');
  for (const override of [{ expiresAt: 50 }, { userId: 'another-account' }, { host: 'https://api.trae.cn' }, { refreshToken: '' }]) {
    fs.writeFileSync(file, JSON.stringify({ ...newer, ...override }));
    assert.equal((await store.readOauth()).token, 'old', 'older or unrelated file must not replace the DSH account');
  }
  fs.writeFileSync(file, '{broken');
  assert.equal((await store.readOauth()).token, 'old', 'unreadable fallback does not break valid DSH record');
  console.log('smoke-credential-selection: PASSED');
} finally { fs.rmSync(scratch, { recursive: true, force: true }); }

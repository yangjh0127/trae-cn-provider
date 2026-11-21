import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { CRED_DIR } from '../src/env.js';

export const SETTINGS_PATH = '/plugins/trae-cn-provider/settings';

export class ModelPreferences {
  constructor(account) {
    this.file = path.join(CRED_DIR, account + '-models.json');
    try {
      this.models = new Map(Object.entries(JSON.parse(fs.readFileSync(this.file, 'utf8'))));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      this.models = new Map();
    }
  }

  save(changes) {
    const updated = new Map([...this.models, ...changes]);
    const temp = this.file + '.' + randomUUID() + '.tmp';
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    try {
      fs.writeFileSync(temp, JSON.stringify(Object.fromEntries(updated), null, 2), { mode: 0o600 });
      fs.renameSync(temp, this.file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
    this.models = updated;
  }
}

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 128 * 1024) throw new RequestError(413, '设置数据过大');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new RequestError(400, '设置数据格式无效');
  }
}

function validateModels(input, catalog) {
  if (!Array.isArray(input) || input.length > catalog.length) throw new RequestError(400, '模型列表无效');
  const entries = new Map(catalog.map((model) => [model.id, model]));
  const changes = new Map();
  for (const model of input) {
    const entry = entries.get(model?.id);
    if (!entry || changes.has(model.id) || typeof model.enabled !== 'boolean') {
      throw new RequestError(400, '模型设置无效，请刷新目录后重试');
    }
    if (model.contextWindow !== undefined &&
        (!Number.isSafeInteger(model.contextWindow) || model.contextWindow <= 0)) {
      throw new RequestError(400, '上下文长度须为正整数');
    }
    if (model.efforts !== undefined &&
        (!Array.isArray(model.efforts) || model.efforts.some((mode) => !entry.effortOptions?.includes(mode)))) {
      throw new RequestError(400, '请选择模型支持的思考模式');
    }
    changes.set(model.id, {
      enabled: model.enabled,
      contextWindow: model.contextWindow,
      efforts: model.efforts,
    });
  }
  return changes;
}

export function createSettingsHandler(accounts, startLogin) {
  return async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    try {
      const local = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;
      const origin = req.headers.origin;
      const sameOrigin = !origin || /^https?:\/\//.test(origin) && new URL(origin).host === req.headers.host;
      if (!local.test(req.headers.host ?? '') || !sameOrigin ||
          !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
          req.headers['x-trae-settings'] !== '1' ||
          ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) {
        throw new RequestError(403, '请从 DSH 设置页访问');
      }
      const url = new URL(req.url, 'http://localhost');
      const account = url.searchParams.get('account');
      if (!Object.hasOwn(accounts, account)) throw new RequestError(400, '请选择 TRAE 版本');
      const route = accounts[account];
      const action = url.searchParams.get('action');
      if (req.method === 'POST' && action === 'login') {
        if (route.store.source === 'local') throw new RequestError(409, '当前个人版使用本机客户端登录');
        startLogin(account, route);
        return send(202, { login: route.login });
      }

      const credentials = await route.store.read();
      const status = {
        signedIn: Boolean(credentials?.refreshToken),
        username: credentials?.username || undefined,
        source: route.store.source,
        login: route.login,
      };
      if (req.method === 'GET' && action === 'status') return send(200, status);
      if (req.method === 'GET' && action === 'catalog') {
        if (!status.signedIn) return send(200, { ...status, models: [] });
        if (url.searchParams.get('reload') === '1') route.adapter.invalidateCatalog();
        const catalog = await route.adapter.catalog(route.provider);
        const models = catalog.map((entry) => {
          const saved = route.preferences.models.get(entry.id);
          return {
            id: entry.id,
            name: entry.name,
            nativeContextWindow: entry.contextWindow,
            supportedEfforts: entry.effortOptions ?? [],
            enabled: saved?.enabled ?? false,
            contextWindow: saved?.contextWindow,
            efforts: saved?.efforts?.filter((mode) => entry.effortOptions?.includes(mode)),
          };
        });
        return send(200, { ...status, models });
      }
      if (req.method === 'POST' && action === 'models') {
        if (!status.signedIn) throw new RequestError(409, '请先登录当前版本');
        const input = await readBody(req);
        const catalog = await route.adapter.catalog(route.provider);
        const changes = validateModels(input, catalog);
        route.preferences.save(changes);
        route.publishModels();
        return send(200, { saved: true });
      }
      throw new RequestError(404, '设置操作不存在');
    } catch (error) {
      send(error.status ?? 502, { error: error.status ? error.message : 'TRAE 暂时无法读取或保存设置，请重试' });
    }
  };
}

import { spawn } from 'node:child_process';
import path from 'node:path';
import {
  LlmError,
  credentialsApi,
  loadModule,
} from './llm.js';
import { TraeAdapter } from './adapter.js';
import { CredentialStore, CRED_FILE } from './credentials.js';
import { createSettingsHandler, ModelPreferences, SETTINGS_PATH } from './settings.js';
import { CRED_DIR, detectEnv } from '../src/env.js';
import { isEnterpriseAccount, webLogin } from '../src/trae-auth.js';
import { TraeProvider, createRequestHandler } from '../src/openai-server.js';

// schemastery is loaded through the same resilient path as the harness
// packages so a bare checkout still imports this module; under a real DSH
// profile the normal specifier resolves first and nothing changes.
//
// The fallback MUST be a Standard Schema, not a plain defaults object: cordis
// validates every plugin's config through `Config['~standard'].validate(...)`
// (see `resolveConfig` in cordis/lib/index.js). A bare object made that call
// throw "Cannot read properties of undefined (reading 'validate')", which is
// not a no-op — it aborts the whole profile boot. Returning `{value}` with the
// defaults merged in keeps a missing schemastery harmless.
const fallbackSchema = (defaults) => ({
  '~standard': {
    version: 1,
    vendor: 'trae-cn-provider',
    validate(value) {
      const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
      return { value: { ...defaults, ...input } };
    },
  },
  default: () => defaults,
  toJSON: () => ({ type: 'object', properties: {}, default: defaults }),
});
let z = null;
try {
  z = (await loadModule('@deepseek-ai/schemastery')).default;
} catch {
  z = null;
}

// x-ide-version-code / x-app-version-code 走数值灰度：>=20260901 返回完整 57 条目
// 目录（实测 20260401→42、20260701→46；再旧会把可聊天模型过滤得只剩个位数）。
const DEFAULT_APP_VERSION_CODE = 20260901;

const Config = z
  ? z.object({
      /** Numeric build code sent as `x-app-version-code` / `x-ide-version-code`. */
      appVersionCode: z.number().default(DEFAULT_APP_VERSION_CODE),
      /** `x-ide-version`; empty means discover it from the local Trae install. */
      ideVersion: z.string().default(''),
      /** Wire style: the verified `chat_v3`, or the experimental `inline_chat`. */
      requestStyle: z.string().default('chat_v3'),
      /** Provider name shown in the model selector. */
      displayName: z.string().default('TRAE 个人版'),
      /** Namespace whose settings section configures this route. */
      settingsNs: z.string().default('trae-cn-provider'),
      /** Mount the OpenAI-compatible surface on the host web server. */
      mountOpenAIEndpoint: z.boolean().default(true),
      /** Path prefix of that surface. */
      openAIPath: z.string().default('/trae-cn'),
      /**
       * Browser origins allowed to call the surface. Empty by default: the
       * endpoint spends the signed-in user's own Trae quota, so a request that
       * carries an `Origin` header is refused unless listed here. Agent/SDK
       * clients (Hermes, openai-python, curl) send no `Origin` and are
       * unaffected.
       */
      allowBrowserOrigins: z.array(z.string()).default([]),
      /**
       * Where the login comes from: `oauth` (browser login only, the default),
       * `local` (read this machine's Trae install), or `auto` (saved OAuth
       * login first, then the local install).
       */
      credentialSource: z.string().default('oauth'),
      /** Edition whose local credential is read: `cn` | `solo` | `sg` | `solo-sg`. */
      edition: z.string().default('cn'),
      /**
       * Caller-facing model id -> a Trae catalog name. Codex's desktop picker
       * ships its own slugs (`deepseek-flash`), which do not exist upstream;
       * an alias lets those requests reach the equivalent Trae model instead
       * of answering 404.
       */
      // `z.dict` (schemastery), not `z.record` (zod) — the former is what this
      // bundle's schema library exposes, and a missing helper aborts plugin boot.
      aliases: z.dict(z.string()).default({}),
    })
  : fallbackSchema({
      appVersionCode: DEFAULT_APP_VERSION_CODE,
      ideVersion: '',
      requestStyle: 'chat_v3',
      displayName: 'TRAE 个人版',
      settingsNs: 'trae-cn-provider',
      mountOpenAIEndpoint: true,
      openAIPath: '/trae-cn',
      allowBrowserOrigins: [],
      credentialSource: 'oauth',
      edition: 'cn',
      aliases: {},
    });

const name = 'trae-cn-provider';
const inject = ['llm'];
const PROVIDER = 'trae-cn';
const CREDENTIAL_REF = 'TRAE_CN_CREDENTIALS';

/** Read one config value whether the object is a live proxy or a plain level. */
function configValue(config, key, fallback) {
  const holder = config?.[key];
  if (holder && typeof holder.get === 'function') {
    try {
      const value = holder.get();
      return value === undefined || value === null || value === '' ? fallback : value;
    } catch {
      return fallback;
    }
  }
  if (holder === undefined || holder === null || holder === '') return fallback;
  return holder;
}

/** Merge configuration overrides into the detected local Trae environment. */
function resolveEnv(config) {
  const detected = detectEnv();
  const override = Number(configValue(config, 'appVersionCode', 0)) || 0;
  const ideVersion = String(configValue(config, 'ideVersion', '') || detected.ideVersion);
  const appVersionCode = override || detected.appVersionCode || detected.ideVersionCode || DEFAULT_APP_VERSION_CODE;
  return {
    ...detected,
    ideVersion,
    appVersionCode,
    ideVersionCode: String(appVersionCode),
    source: override ? 'config' : detected.source,
  };
}

/**
 * The command that opens the authorize URL, as `{command, args}`.
 *
 * Windows must NOT go through `cmd /c start "" <url>`: Node quotes an argument
 * only when it contains whitespace or a double quote, and an authorize URL has
 * neither — so cmd receives the query string unquoted, splits on the first `&`,
 * and opens only `https://www.trae.cn/authorization?login_version=1`. The
 * enterprise console then finds no `auth_from` / `login_trace_id` / `device_id`
 * / `auth_callback_url`, its `Le()` guard returns "missing-params", and the
 * browser reports `Authorization failed: Error: 参数异常，请重新登录` while the
 * plugin's loopback listener waits forever.
 *
 * `rundll32 url.dll,FileProtocolHandler` takes the URL as a single argv entry,
 * so nothing re-parses the `&`.
 * @param {string} platform - `process.platform`.
 * @param {string} url - authorize URL (contains `&`, must survive intact).
 * @returns {{command: string, args: string[]}} spawn arguments.
 */
export function browserCommand(platform, url) {
  if (platform === 'win32') return { command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', url] };
  if (platform === 'darwin') return { command: 'open', args: [url] };
  return { command: 'xdg-open', args: [url] };
}

/** Best-effort browser launch for the authorization URL. */
function openBrowser(ctx, url, logger) {
  try {
    const opener = typeof ctx?.get === 'function' ? ctx.get('openInApp', false) : undefined;
    if (opener) {
      if (typeof opener.openUrl === 'function') {
        opener.openUrl(url);
        return;
      }
      if (typeof opener.open === 'function') {
        opener.open(url);
        return;
      }
      if (typeof opener === 'function') {
        opener(url);
        return;
      }
    }
  } catch (err) {
    logger?.debug?.(`[trae-cn] openInApp 不可用: ${err?.message ?? err}`);
  }
  try {
    const { command, args } = browserCommand(process.platform, url);
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      ...(process.platform === 'win32' ? { windowsHide: true } : {}),
    });
    if (process.platform === 'win32') {
      // Fallback only when rundll32 is unavailable; the quotes are explicit
      // because Node will not add them around a URL that has no spaces.
      child.on('error', () => {
        try {
          spawn('cmd', ['/c', 'start', '', `"${url}"`], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
          }).unref();
        } catch (err) {
          logger?.debug?.(`[trae-cn] cmd 回退失败: ${err?.message ?? err}`);
        }
      });
    }
    child.unref();
  } catch (err) {
    logger?.debug?.(`[trae-cn] 无法自动打开浏览器: ${err?.message ?? err}`);
  }
}

/**
 * Register the Trae CN provider route.
 * @param {any} ctx - the owning plugin context.
 * @param {any} config - validated plugin configuration.
 */
function apply(ctx, config) {
  const logger = ctx.logger ?? console;
  const env = resolveEnv(config);
  const credentialSource = String(configValue(config, 'credentialSource', 'oauth'));
  const edition = String(configValue(config, 'edition', 'cn'));
  const requestStyle = String(configValue(config, 'requestStyle', 'chat_v3'));
  const displayName = String(configValue(config, 'displayName', 'TRAE 个人版'));
  const settingsNs = ctx.fiber?.entry?.options?.id || configValue(config, 'settingsNs', name);
  const openAIPath = String(configValue(config, 'openAIPath', '/trae-cn')).replace(/\/+$/, '');

  function registerAccount(account, provider, label) {
    const enterprise = account === 'enterprise';
    const preferences = new ModelPreferences(account);
    const store = new CredentialStore({
      ctx,
      scope: name,
      id: provider,
      source: enterprise ? 'oauth' : credentialSource,
      edition,
      fallbackFile: enterprise ? path.join(CRED_DIR, 'enterprise-credentials.json') : CRED_FILE,
      accept: (creds) => isEnterpriseAccount(creds) === enterprise,
    });
    const adapter = new TraeAdapter({
      ctx, env, credentials: store, logger, requestStyle, displayName: label,
      modelPreference: (id) => preferences.models.get(id),
    });
    const registration = ctx.llm.registerAdapter([provider], adapter);
    return {
      provider, adapter, store, preferences, label,
      login: 'idle',
      publishModels: () => registration?.replace?.([provider]),
    };
  }

  const accounts = {
    personal: registerAccount('personal', PROVIDER, displayName),
    enterprise: registerAccount('enterprise', 'trae-cn-enterprise', 'TRAE 企业版'),
  };
  const { adapter, store } = accounts.personal;
  const enterpriseStore = accounts.enterprise.store;
  const readEnterprise = enterpriseStore.readOauth.bind(enterpriseStore);
  const migrateEnterprise = (async () => {
    if (await readEnterprise()) return;
    const legacy = new CredentialStore({ ctx, accept: isEnterpriseAccount });
    const creds = await legacy.readOauth();
    if (creds) await enterpriseStore.write(creds);
  })().catch(() => logger.warn?.('[trae-cn] 旧企业登录迁移失败，请从设置重新授权'));
  enterpriseStore.readOauth = async () => {
    await migrateEnterprise;
    return readEnterprise();
  };
  ctx.llm.registerConfigurableProviders(Object.values(accounts).map(({ provider, label }) => ({
    provider, displayName: label, settingsNs, settingsPath: [], declared: false,
  })));

  function startLogin(account, route) {
    if (route.login === 'pending') return;
    route.login = 'pending';
    void (async () => {
      try {
        const creds = await webLogin({
          account,
          ideVersion: env.ideVersion,
          timeoutMs: 5 * 60 * 1000,
          onAuthorizeUrl: (url) => openBrowser(ctx, url, logger),
          onProgress: () => {},
        });
        await migrateEnterprise;
        const outcome = await route.store.write(creds);
        route.adapter.forcedCreds = null;
        if (!outcome.record && !outcome.file) throw new Error('Could not save TRAE credentials');
        route.adapter.invalidateCatalog();
        route.login = 'success';
        route.publishModels();
      } catch {
        route.login = 'failed';
      }
    })();
  }

  // OpenAI-compatible surface on the host web server. `createRequestHandler`
  // returns a bare `(req, res)` handler — `createServer` returns an
  // `http.Server`, which is not callable and made every mounted request fail
  // as an opaque 400.
  if (configValue(config, 'mountOpenAIEndpoint', true)) {
    const provider = new TraeProvider({
      env,
      credentials: null,
      logger,
      aliases: configValue(config, 'aliases', {}),
    });
    // Point the standalone provider's refresh loop at the same credential
    // timeline as the adapter, so `credentialSource: local` works through this
    // surface too and a rotated token is never written twice.
    provider.ensureFresh = async () => {
      provider.creds = await adapter.ensureFresh();
      return provider.creds;
    };
    try {
      provider.creds = store.source === 'local' ? store.readLocal() : null;
    } catch (err) {
      logger.warn?.(`[trae-cn] ${err?.message ?? err}`);
    }
    const allowBrowserOrigins = configValue(config, 'allowBrowserOrigins', []);
    const inner = createRequestHandler(provider, { allowOrigins: allowBrowserOrigins });
    if (Array.isArray(allowBrowserOrigins) && allowBrowserOrigins.length) {
      logger.warn?.(
        `[trae-cn] allowBrowserOrigins 非空（${allowBrowserOrigins.join(', ')}）：这些网页来源可以消耗你的 Trae 额度，确需如此再保留。`,
      );
    }
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => {
        const webServer = typeof ctx.get === 'function' ? ctx.get('webServer', false) : undefined;
        if (!webServer || typeof webServer.register !== 'function') {
          logger.warn?.(
            `[trae-cn] 未找到 webServer 服务，OpenAI 兼容接口 ${openAIPath} 未挂载（可用 "node src/cli.js serve" 独立启动）`,
          );
          return () => {};
        }
        const handler = (req, res) => {
          const original = req.url ?? '/';
          const queryIndex = original.indexOf('?');
          const pathname = queryIndex < 0 ? original : original.slice(0, queryIndex);
          const search = queryIndex < 0 ? '' : original.slice(queryIndex);
          const rest = pathname.startsWith(openAIPath) ? pathname.slice(openAIPath.length) : pathname;
          req.url = `${rest || '/'}${search}`;
          try {
            return inner(req, res);
          } finally {
            req.url = original;
          }
        };
        const disposer = webServer.register({ kind: 'prefix', path: openAIPath, handler });
        logger.info?.(`[trae-cn] OpenAI 兼容接口已挂载：${openAIPath}/v1/chat/completions`);
        return disposer;
      });
    }
  }

  ctx.effect(() => {
    const webServer = ctx.get?.('webServer', false);
    return webServer?.register({
      kind: 'exact', path: SETTINGS_PATH, handler: createSettingsHandler(accounts, startLogin),
    });
  });

  return { adapter, store, env, provider: PROVIDER, credentialRef: CREDENTIAL_REF };
}

export { Config, apply, inject, name, PROVIDER, CREDENTIAL_REF, CRED_FILE, credentialsApi };
export default { name, inject, Config, apply };

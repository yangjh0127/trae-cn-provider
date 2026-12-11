#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
function harness(fetch) {
  let plugin;
  let cursor = 0;
  const state = [];
  let effects = [];
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState(initial) {
      const index = cursor++;
      if (!(index in state)) state[index] = initial;
      return [state[index], (value) => { state[index] = typeof value === 'function' ? value(state[index]) : value; }];
    },
    useEffect(fn) { effects.push(fn); },
  };
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load(value) { plugin = value.factory(() => react); } } },
    fetch, URLSearchParams, AbortSignal, setTimeout, clearTimeout,
  });
  let Page;
  plugin.apply({ slots: { inject(_, fn) { fn(); }, register(_, component) { Page = component; } } });
  const page = Page();
  const Panel = page.children.find((node) => node?.type?.name === 'AccountPanel').type;
  state.length = 0;
  return {
    render() { cursor = 0; effects = []; return Panel({ account: 'enterprise', active: true }); },
    start() { for (const effect of effects) effect(); },
  };
}
function find(node, predicate) {
  if (!node || typeof node !== 'object') return undefined;
  if (predicate(node)) return node;
  for (const child of node.children ?? []) { const result = find(child, predicate); if (result) return result; }
}
const button = (tree, label) => find(tree, (node) => node.type === 'button' && node.children.includes(label));
const requests = [];
const panel = harness(async (url, options) => {
  requests.push(url);
  assert(options.signal, 'every settings request has a timeout signal');
  if (url.includes('action=status')) return { ok: true, json: async () => ({ signedIn: true, source: 'oauth', login: 'idle' }) };
  return { ok: false, json: async () => ({ error: 'catalog unavailable' }) };
});
let tree = panel.render();
assert.equal(button(tree, '浏览器登录').props.disabled, false, 'empty model arrays must not count as unsaved edits');
panel.start();
await new Promise((resolve) => setImmediate(resolve));
tree = panel.render();
assert.equal(requests.length, 2);
assert.equal(button(tree, '重新登录').props.disabled, false, 'login remains usable after catalog failure');
assert.equal(button(tree, '刷新模型').props.disabled, false, 'catalog failure can be retried');
assert(find(tree, (node) => node.props.role === 'alert').children.includes('catalog unavailable'));
assert(!JSON.stringify(tree).includes('正在加载'), 'catalog failure does not hide the loaded account status');
console.log('smoke-settings-client: PASSED');

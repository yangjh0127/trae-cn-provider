window.__ModuleLoader__.load({
  id: 'trae-cn-provider',
  factory(require) {
    const { createElement: h, useEffect, useState } = require('react');
    const endpoint = '/plugins/trae-cn-provider/settings';

    async function request(account, action, body, reload = false) {
      const query = new URLSearchParams({ account, action });
      if (reload) query.set('reload', '1');
      const headers = { 'x-trae-settings': '1', accept: 'application/json' };
      const options = { headers };
      if (body !== undefined) {
        headers['content-type'] = 'application/json';
        options.method = 'POST';
        options.body = JSON.stringify(body);
      }
      options.signal = AbortSignal.timeout(30_000);
      const response = await fetch(endpoint + '?' + query, options);
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'TRAE 请求失败');
      return result;
    }

    function ModelRow({ model, onChange }) {
      const selected = model.efforts ?? model.supportedEfforts;
      return h('fieldset', { style: styles.model },
        h('legend', null, model.name),
        h('label', { style: styles.choice },
          h('input', {
            type: 'checkbox', checked: model.enabled,
            onChange: (event) => onChange({ enabled: event.target.checked }),
          }),
          '在对话模型列表中显示'),
        h('label', { style: styles.choice },
          '上下文长度',
          h('input', {
            type: 'number', min: 1, step: 1, style: styles.input,
            value: model.contextWindow ?? '',
            placeholder: model.nativeContextWindow ? String(model.nativeContextWindow) : '上游默认',
            onChange: (event) => onChange({
              contextWindow: event.target.value === '' ? undefined : event.target.valueAsNumber,
            }),
          }),
          'tokens'),
        model.supportedEfforts.length > 0 && h('div', { style: styles.choice },
          '思考模式',
          ...model.supportedEfforts.map((mode) => h('label', { key: mode, style: styles.choice },
            h('input', {
              type: 'checkbox', checked: selected.includes(mode),
              onChange: (event) => {
                const checked = event.target.checked;
                const efforts = model.supportedEfforts.filter((item) => item === mode ? checked : selected.includes(item));
                onChange({ efforts });
              },
            }),
            mode)),
          model.efforts !== undefined && h('button', {
            type: 'button', style: styles.button, onClick: () => onChange({ efforts: undefined }),
          }, '恢复默认')),
      );
    }

    function AccountPanel({ account, active }) {
      const [status, setStatus] = useState(null);
      const [draft, setDraft] = useState([]);
      const [saved, setSaved] = useState([]);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const dirty = draft.length !== saved.length || draft.some((model, index) => model !== saved[index]);

      async function refresh(reload = false) {
        const current = await request(account, 'status');
        setStatus(current);
        const next = await request(account, 'catalog', undefined, reload);
        setStatus(next);
        if (next.models) {
          setDraft(next.models);
          setSaved(next.models);
        }
        return next;
      }

      async function run(operation) {
        setBusy(true);
        setError('');
        setNotice('');
        try {
          await operation();
        } catch (failure) {
          setError(failure.name === 'TimeoutError' ? '请求超时，请重试；如持续失败，请检查 DSH 插件日志。' : failure.message);
        } finally {
          setBusy(false);
        }
      }

      useEffect(() => {
        if (active && status === null) void run(() => refresh());
      }, [active]);

      useEffect(() => {
        if (status?.login !== 'pending') return;
        let stopped = false;
        let timer;
        async function poll() {
          try {
            const next = await request(account, 'status');
            if (stopped) return;
            if (next.login === 'pending') {
              timer = setTimeout(poll, 1500);
              return;
            }
            setStatus(next);
            if (next.login === 'failed') setError('授权未完成，请检查浏览器后重新登录。');
            else void run(() => refresh());
          } catch (failure) {
            if (stopped) return;
            setError(failure.name === 'TimeoutError' ? '请求超时，请重试；如持续失败，请检查 DSH 插件日志。' : failure.message);
            timer = setTimeout(poll, 3000);
          }
        }
        timer = setTimeout(poll, 1500);
        return () => {
          stopped = true;
          clearTimeout(timer);
        };
      }, [status?.login]);

      const pending = status?.login === 'pending';
      return h('section', { hidden: !active, role: 'tabpanel', id: account + '-panel', 'aria-labelledby': account + '-tab' },
        h('div', { style: styles.toolbar },
          h('span', null, pending ? '请在浏览器内完成授权' : status?.signedIn
            ? '已登录' + (status.username ? ' · ' + status.username : '')
            : status ? '未登录' : error ? '加载失败，请重试' : '正在加载…'),
          status?.source !== 'local' && h('button', {
            type: 'button', style: styles.button, disabled: busy || pending || dirty,
            onClick: () => void run(async () => {
              const result = await request(account, 'login', {});
              setStatus({ ...status, login: result.login });
            }),
          }, status?.signedIn ? '重新登录' : '浏览器登录'),
          h('button', {
            type: 'button', style: styles.button, disabled: busy || pending || dirty,
            onClick: () => void run(() => refresh(true)),
          }, '刷新模型'),
        ),
        error && h('p', { role: 'alert' }, error),
        notice && h('p', { role: 'status' }, notice),
        status?.signedIn && draft.length > 0 && h('form', {
          onSubmit: (event) => {
            event.preventDefault();
            void run(async () => {
              const changes = draft.filter((model, index) => model !== saved[index]);
              await request(account, 'models', changes);
              setSaved(draft);
              setNotice('模型设置已保存。');
            });
          },
        },
          h('div', { style: styles.toolbar },
            h('strong', null, '可用模型'),
            h('span', null, draft.filter((model) => model.enabled).length + ' 个已选'),
            h('button', { type: 'submit', style: styles.button, disabled: !dirty || busy || pending }, '保存设置'),
            h('button', {
              type: 'button', style: styles.button, disabled: !dirty || busy,
              onClick: () => setDraft(saved),
            }, '放弃修改')),
          h('fieldset', { disabled: busy || pending, style: styles.list }, ...draft.map((model) => h(ModelRow, {
            key: model.id, model,
            onChange: (change) => setDraft((models) => models.map((item) => item.id === model.id ? { ...item, ...change } : item)),
          }))),
        ),
        status?.signedIn && draft.length === 0 && !busy && h('p', null, '暂无可用模型。'),
      );
    }

    const tabs = [['personal', '个人会员版'], ['enterprise', '企业版']];

    function SettingsPage() {
      const [account, setAccount] = useState('personal');
      return h('div', { style: styles.page },
        h('div', { role: 'tablist', 'aria-label': 'TRAE 版本', style: styles.tabs },
          ...tabs.map(([id, label]) => h('button', {
            key: id, id: id + '-tab', role: 'tab', type: 'button',
            'aria-selected': id === account, 'aria-controls': id + '-panel',
            tabIndex: id === account ? 0 : -1,
            style: { ...styles.button, fontWeight: id === account ? 700 : 400 },
            onClick: () => setAccount(id),
            onKeyDown: (event) => {
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
              event.preventDefault();
              const next = event.key === 'Home' ? 'personal' : event.key === 'End' ? 'enterprise'
                : id === 'personal' ? 'enterprise' : 'personal';
              setAccount(next);
              event.currentTarget.ownerDocument.getElementById(next + '-tab')?.focus();
            },
          }, label))),
        ...tabs.map(([id]) => h(AccountPanel, { key: id, account: id, active: id === account })),
      );
    }

    const styles = {
      page: { padding: '4px 0 24px', maxWidth: 840 },
      tabs: { display: 'flex', gap: 8, paddingBottom: 12, borderBottom: '1px solid color-mix(in srgb, currentColor 18%, transparent)' },
      toolbar: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 12, padding: '12px 0' },
      list: { border: 0, padding: 0, margin: 0, minWidth: 0, display: 'grid', gap: 10 },
      model: { border: '1px solid color-mix(in srgb, currentColor 20%, transparent)', borderRadius: 8, padding: '8px 12px', minWidth: 0 },
      choice: { display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, margin: '2px 12px 2px 0' },
      button: { border: '1px solid color-mix(in srgb, currentColor 24%, transparent)', borderRadius: 6, padding: '5px 10px', color: 'inherit', font: 'inherit' },
      input: { border: '1px solid color-mix(in srgb, currentColor 24%, transparent)', borderRadius: 4, padding: '3px 6px', width: 95, color: 'inherit', font: 'inherit' },
    };

    return {
      name: 'trae-cn-provider',
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'trae-cn-provider', order: 36, label: () => 'TRAE',
        }, SettingsPage));
      },
    };
  },
});

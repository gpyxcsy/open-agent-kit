window.__ModuleLoader__.load({
  id: '@local/dsh-assistant-rewind',
  factory: (require) => {
    'use strict';
    const module = { exports: {} };
    const exports = module.exports;
    const React = require('react');
    const jsx = require('react/jsx-runtime');

    const NS = 'assistantRewind';
    const REWIND_ENDPOINT = './api/dsh-assistant-rewind/v1/rewind';

    const DICTS = {
      zh: {
        'btn.label': '回退',
        'btn.title': '回退并撤回此条助手回复及本轮触发消息',
        'btn.confirm': '确认回退？',
        'btn.busy': '回退中…',
        'btn.done': '已回退',
        'btn.error': '回退失败',
        'cancel': '取消'
      },
      en: {
        'btn.label': 'Rewind',
        'btn.title': 'Rewind this assistant reply and its triggering turn message',
        'btn.confirm': 'Rewind?',
        'btn.busy': 'Rewinding…',
        'btn.done': 'Rewound',
        'btn.error': 'Failed',
        'cancel': 'Cancel'
      }
    };

    const CSS = `
.oak-ar-wrap { display: inline-flex; align-items: center; gap: 4px; }
.oak-ar-btn {
  display: inline-flex; align-items: center; gap: 4px;
  height: 24px; padding: 0 7px; border-radius: 6px;
  border: none; background: transparent;
  color: var(--dsw-alias-label-tertiary, #64748b);
  font: inherit; font-size: 12px; line-height: 1;
  cursor: pointer; transition: background-color .15s ease, color .15s ease;
}
.oak-ar-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(56, 91, 192, 0.1));
  color: var(--dsw-alias-label-primary, #18294d);
}
.oak-ar-btn[data-confirm="true"] {
  background: rgba(209, 67, 67, 0.12);
  color: #c53030;
  font-weight: 600;
}
.oak-ar-btn:disabled { opacity: 0.55; cursor: wait; }
.oak-ar-err { font-size: 11px; color: #c53030; margin-left: 2px; }
`;

    const inject = ['slots', 'locale', 'sessions'];

    function RewindIcon() {
      return jsx.jsxs('svg', {
        width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true',
        children: [
          jsx.jsx('path', { d: 'M9 14L4 9l5-5' }),
          jsx.jsx('path', { d: 'M20 20v-7a4 4 0 0 0-4-4H4' })
        ]
      });
    }

    function apply(ctx) {
      const t = ctx.locale.bind(NS);
      ctx.effect(() => ctx.locale.register(NS, DICTS), 'dsh-assistant-rewind: locale');

      ctx.effect(() => {
        if (typeof document === 'undefined') return () => {};
        const style = document.createElement('style');
        style.dataset.plugin = '@local/dsh-assistant-rewind';
        style.textContent = CSS;
        document.head.appendChild(style);
        return () => style.remove();
      }, 'dsh-assistant-rewind: styles');

      function AssistantRewindAction({ messageId, sessionId }) {
        const [confirming, setConfirming] = React.useState(false);
        const [busy, setBusy] = React.useState(false);
        const [errorText, setErrorText] = React.useState('');

        React.useEffect(() => {
          if (!confirming) return undefined;
          const timer = setTimeout(() => setConfirming(false), 3800);
          return () => clearTimeout(timer);
        }, [confirming]);

        if (!messageId || !sessionId) return null;

        const onClick = async (e) => {
          e.stopPropagation();
          if (busy) return;
          if (!confirming) {
            setErrorText('');
            setConfirming(true);
            return;
          }
          setConfirming(false);
          setBusy(true);
          setErrorText('');
          try {
            const res = await fetch(REWIND_ENDPOINT, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ sessionId, messageId })
            });
            const data = await res.json().catch(() => null);
            if (!res.ok || !data || data.ok !== true) {
              setErrorText((data && data.message) || t('btn.error'));
            }
          } catch (err) {
            setErrorText(err instanceof Error ? err.message : t('btn.error'));
          } finally {
            setBusy(false);
          }
        };

        return jsx.jsxs('span', {
          className: 'oak-ar-wrap',
          children: [
            jsx.jsxs('button', {
              type: 'button',
              className: 'oak-ar-btn',
              disabled: busy,
              'data-confirm': confirming ? 'true' : 'false',
              title: t('btn.title'),
              'aria-label': t('btn.title'),
              onClick,
              children: [
                jsx.jsx(RewindIcon, {}),
                jsx.jsx('span', {
                  children: busy ? t('btn.busy') : confirming ? t('btn.confirm') : t('btn.label')
                })
              ]
            }),
            confirming && !busy ? jsx.jsx('button', {
              type: 'button',
              className: 'oak-ar-btn',
              onClick: (e) => { e.stopPropagation(); setConfirming(false); },
              children: t('cancel')
            }) : null,
            errorText ? jsx.jsx('span', { className: 'oak-ar-err', children: errorText }) : null
          ]
        });
      }

      ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({
        name: 'conversation.chat.assistant-actions',
        id: 'oak-assistant-rewind',
        order: 25,
        locale: NS,
        inject: (sessionId) => ({ sessionId })
      }, AssistantRewindAction));
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  }
});

window.__ModuleLoader__.load({
  id: '@local/dsh-session-delete',
  factory: (require) => {
    'use strict';
    const module = { exports: {} };
    const exports = module.exports;
    const React = require('react');
    const jsx = require('react/jsx-runtime');
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives');
    const storeMod = require('@deepseek-ai/dsh-client-store');

    const NS = 'sessionDelete';
    const DELETE_ENDPOINT = './api/dsh-session-delete/v1/delete';

    const DICTS = {
      zh: {
        'menu.delete': '删除会话',
        'menu.failure': '删除会话失败，请重试',
        'confirm.title': '永久删除会话',
        'confirm.desc': '确定要永久删除会话“{title}”吗？此操作会移除该会话的聊天日志、归档记录与回退快照，且无法恢复。',
        'confirm.cancel': '取消',
        'confirm.action': '确认删除',
        'confirm.pending': '正在删除…',
        'toast.deleted': '已永久删除会话'
      },
      en: {
        'menu.delete': 'Delete session',
        'menu.failure': 'Could not delete session. Try again.',
        'confirm.title': 'Permanently delete session',
        'confirm.desc': 'Permanently delete session "{title}"? This removes its chat log, archive entry, and rewind snapshots and cannot be undone.',
        'confirm.cancel': 'Cancel',
        'confirm.action': 'Delete',
        'confirm.pending': 'Deleting…',
        'toast.deleted': 'Session deleted'
      }
    };

    const inject = ['contextMenus', 'slots', 'sessions', 'locale', 'uiWorkspace'];

    function apply(ctx) {
      const t = ctx.locale.bind(NS);
      ctx.effect(() => ctx.locale.register(NS, DICTS), 'dsh-session-delete: locale');

      const pendingStore = storeMod.createSnapshotStore(null);
      const usePending = (selector) => {
        const snap = React.useSyncExternalStore(pendingStore.subscribe, pendingStore.getSnapshot, pendingStore.getSnapshot);
        return selector ? selector(snap) : snap;
      };

      const executeDelete = async (sessionId) => {
        const res = await fetch(DELETE_ENDPOINT, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId, confirm: true })
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data || data.ok !== true) {
          throw new Error((data && data.message) || t('menu.failure'));
        }
        // Refresh client session list and clear selection if currently open
        const uiWs = ctx.get('uiWorkspace');
        const sessions = ctx.get('sessions');
        try {
          if (sessions && typeof sessions.handleSessionRemoved === 'function') {
            sessions.handleSessionRemoved(sessionId);
          }
          if (sessions && typeof sessions.refresh === 'function') {
            await sessions.refresh();
          }
        } catch {}
        try {
          // If the deleted session was archived/active, fall back gracefully
          const list = sessions?.list?.getSnapshot?.();
          if (list && list.byId && list.byId[sessionId] && uiWs && typeof uiWs.archiveSession === 'function') {
            await uiWs.archiveSession(sessionId, { stopActivity: true }).catch(() => {});
          }
        } catch {}
        ctx.contextMenus.notify(t('toast.deleted'), true);
      };

      function DeleteConfirmModal() {
        const req = usePending((s) => s);
        const [busy, setBusy] = React.useState(false);
        const [err, setErr] = React.useState(null);

        if (!req) return null;

        const close = () => {
          if (busy) return;
          setErr(null);
          pendingStore.set(null);
        };

        const confirm = () => {
          if (busy) return;
          setBusy(true);
          setErr(null);
          executeDelete(req.sessionId).then(
            () => {
              setBusy(false);
              pendingStore.set(null);
            },
            (reason) => {
              setBusy(false);
              setErr(reason instanceof Error ? reason.message : String(reason));
            }
          );
        };

        return jsx.jsx(primitives.Modal, {
          open: true,
          onClose: close,
          closeLabel: t('confirm.cancel'),
          title: t('confirm.title'),
          description: t('confirm.desc', { title: req.displayTitle || req.sessionId }),
          footer: jsx.jsxs(jsx.Fragment, {
            children: [
              jsx.jsx(primitives.Button, {
                variant: 'outline',
                disabled: busy,
                onClick: close,
                children: t('confirm.cancel')
              }),
              jsx.jsx(primitives.Button, {
                variant: 'danger',
                disabled: busy,
                onClick: confirm,
                children: busy ? t('confirm.pending') : t('confirm.action')
              })
            ]
          }),
          children: err ? jsx.jsx('p', {
            style: { color: 'var(--dsw-alias-state-error-primary, #d14343)', margin: '8px 0 0', fontSize: 13 },
            children: err
          }) : null
        });
      }

      ctx.effect(() => ctx.contextMenus.register({
        id: 'session.delete-permanently',
        target: 'session',
        order: 650,
        observe: () => [ctx.locale],
        resolve: (target) => [
          {
            id: 'delete',
            label: t('menu.delete'),
            icon: { key: 'workspace.delete' },
            danger: true,
            afterContent: true,
            separatorBefore: true,
            failureLabel: t('menu.failure'),
            run: () => {
              pendingStore.set({
                sessionId: target.sessionId,
                displayTitle: target.displayTitle || target.sessionId
              });
            }
          }
        ]
      }), 'dsh-session-delete: session context menu');

      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'dsh-session-delete.confirm',
        locale: NS
      }, DeleteConfirmModal));
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  }
});

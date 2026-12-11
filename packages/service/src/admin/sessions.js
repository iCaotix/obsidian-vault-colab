// @ts-check

/** @import { AdminSessionInfo } from '@vault-colab/shared' */
import { api } from './api.js';
import { ago, when } from './dom.js';
import { button, list, row } from './ui.js';

// The Sessions page: every device logged in, and ending one.

/** @param {AdminSessionInfo[]} sessions */
export function render(sessions) {
  list(
    'sessions',
    sessions.map((s) =>
      row(
        s.current ? `${s.device_name} (this page)` : s.device_name,
        [
          [s.username, s.client_version ? `plugin ${s.client_version}` : null].filter(Boolean).join(' · '),
          `last used ${ago(s.last_used_at)} · logged in ${when(s.created_at)}`,
        ],
        s.current ? null : button('End', () => api('DELETE', `/admin/sessions/${s.id}`), 'danger', true),
      ),
    ),
    'No sessions.',
  );
}

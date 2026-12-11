// @ts-check

/** @import { AdminShareInfo } from '@vault-colab/shared' */
import { state, when } from './dom.js';
import { list, row } from './ui.js';

// The Shares page: every folder shared, by whom and with whom.

/** @param {AdminShareInfo[]} shares */
export function render(shares) {
  list(
    'shares',
    shares.map((s) =>
      row(
        s.path,
        [
          s.repo,
          `${s.shared_by} → ${s.recipient} · ${s.mode === 'rw' ? 'can edit' : 'read only'} · since ${when(s.created_at)}`,
        ],
        state(s.state),
      ),
    ),
    'Nothing is shared.',
  );
}

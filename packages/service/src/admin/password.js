// @ts-check

import { api } from './api.js';
import { $ } from './dom.js';
import { notice, showError } from './ui.js';
import { view } from './view.js';

// The Password page: the admin's own password, without the current one for
// an account made with a setup link.

/** @param {boolean} hasPassword */
export function render(hasPassword) {
  $('current-password-item').hidden = !hasPassword;
  /** @type {HTMLInputElement} */ ($('password-form', HTMLFormElement).elements.namedItem('current')).required =
    hasPassword;
}

/** @param {() => Promise<void>} refresh */
export function wire(refresh) {
  const node = $('password-form', HTMLFormElement);
  node.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = new FormData(node);
    if (form.get('new') !== form.get('repeat')) {
      notice('The two new passwords differ.', true);
      return;
    }
    try {
      await api('PATCH', '/me', { password: { current: form.get('current') ?? '', new: form.get('new') } });
      node.reset();
      view.afterRefresh = 'Password changed. Every other session of your account ended.';
      await refresh();
    } catch (err) {
      showError(err);
    }
  });
}

import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';
import { adminPage } from '../src/admin-page.ts';
import { ADMIN_PASSWORD, passwordOf, type Service, until, useService } from './service.ts';

// jsdom runs the bundle that the service gives, and the service of the block
// answers its requests. Each test opens the page again, logged out.

const windows: JSDOM[] = [];

afterEach(() => {
  for (const dom of windows.splice(0)) dom.window.close();
});

/** The second click of a button with a confirmation is valid only after this time (admin/ui.tsx). */
const CONFIRM_MIN_MS = 500;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function openPage(s: Service) {
  const html = await (await s.app.request('/admin')).text();
  const script = await (await s.app.request('/admin/main.js')).text();
  const dom = new JSDOM(html, {
    url: 'https://collab.example/admin',
    pretendToBeVisual: true,
    runScripts: 'outside-only',
  });
  windows.push(dom);
  const w = dom.window;
  w.fetch = ((path: string, init?: RequestInit) => Promise.resolve(s.app.request(path, init))) as typeof fetch;
  // These functions are not in jsdom.
  w.HTMLElement.prototype.scrollIntoView = () => {};
  // The test changes the clock, because the second click of a button with a confirmation uses it.
  let clock = Date.now();
  w.Date.now = () => clock;
  w.eval(script);
  const d = w.document;

  // Without the contents of hidden elements, for example the pages that are not selected.
  const shown = (node: Element) => node.closest('[hidden]') === null;
  const visibleText = (node: Node): string =>
    node.nodeType === w.Node.TEXT_NODE
      ? (node.textContent ?? '')
      : node instanceof w.Element && node.hasAttribute('hidden')
        ? ''
        : [...node.childNodes].map(visibleText).join('');
  const text = () => visibleText(d.body);
  const first = <T extends Element>(selector: string) => [...d.querySelectorAll<T>(selector)].find(shown);
  const buttons = (within: ParentNode = d) => [...within.querySelectorAll('button')].filter(shown);
  const row = (words: string) =>
    [...d.querySelectorAll<HTMLElement>('.setting-item')].find((r) => shown(r) && r.textContent?.includes(words));

  const page = {
    window: w,
    document: d,
    text,
    row,
    first,
    async shows(words: string) {
      const shown = await until(() => text().includes(words));
      expect(shown, `the page shows "${words}"; it shows: ${text().slice(0, 600)}`).toBe(true);
    },
    async lacks(words: string) {
      expect(await until(() => !text().includes(words)), `the page no longer shows "${words}"`).toBe(true);
    },
    async button(label: string, within?: () => ParentNode | undefined): Promise<HTMLButtonElement> {
      const find = () => buttons(within?.() ?? d).find((b) => b.textContent?.trim() === label);
      const found = await until(() => find() !== undefined);
      expect(found, `a button "${label}"; the page shows: ${text().slice(0, 600)}`).toBe(true);
      return find()!;
    },
    async click(label: string, within?: () => ParentNode | undefined) {
      (await page.button(label, within)).click();
    },
    type(selector: string, value: string) {
      const field = first<HTMLInputElement | HTMLSelectElement>(selector);
      if (!field) throw new Error(`no ${selector}`);
      field.value = value;
      field.dispatchEvent(new w.Event(field instanceof w.HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
    },
    submit(selector = 'form') {
      const form = first<HTMLFormElement>(selector);
      if (!form) throw new Error(`no ${selector}`);
      form.requestSubmit();
    },
    /** Moves the clock of the page forward. Other timers do not wait for it. */
    later(ms: number) {
      clock += ms;
    },
    go(tab: string) {
      w.location.hash = `#${tab}`;
    },
    async logIn(fields: { username?: string; password?: string; setup?: string }) {
      await page.shows('Log in');
      for (const [name, value] of Object.entries(fields)) page.type(`form.modal input[name="${name}"]`, value);
      page.submit('form.modal');
    },
  };
  return page;
}

describe('the bundle', () => {
  it('leaves no esbuild process after the page is bundled', () => {
    expect(adminPage().script.byteLength).toBeGreaterThan(0);
    // The worker of buildSync and its process use much memory while the service runs.
    const children = execFileSync('ps', ['-A', '-o', 'ppid=,command='])
      .toString()
      .split('\n')
      .filter((line) => line.trim().split(' ')[0] === String(process.pid));
    expect(children.filter((line) => line.includes('esbuild --service'))).toEqual([]);
  });

  it('uses the module of each icon, never the index of lucide-preact', () => {
    // With the index, esbuild parses all the icons at the start, which uses most of the memory of the container.
    const dir = new URL('../src/admin/', import.meta.url);
    const sources = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f));
    const barrel = sources.filter((f) =>
      /^import (?!type )[^;]*from 'lucide-preact'/m.test(readFileSync(new URL(f, dir), 'utf8')),
    );
    expect(barrel).toEqual([]);
  });
});

describe('the admin page in a browser', () => {
  const s = useService({ people: ['anna'] });

  it('gives access only to an admin, and draws all the pages from the sidebar', async () => {
    const page = await openPage(s);
    await page.logIn({ username: 'anna', password: passwordOf('anna') });
    await page.shows('This page is only for the admin.');
    await page.logIn({ username: 'admin', password: ADMIN_PASSWORD });
    await page.shows('admin · Vault Collab admin');

    for (const [tab, words] of [
      ['status', 'Automatic saves at night'],
      ['activity', 'admin logged in on Admin page'],
      ['accounts', 'logs in with a password'],
      ['invites', 'You make them under Accounts, one for each device.'],
      ['sessions', 'Admin page (this page)'],
      ['vaults', 'There are no vaults.'],
      ['repos', 'There are no repos.'],
      ['shares', 'There are no shared folders.'],
      ['peers', 'Join a different service'],
      ['password', 'New password again'],
    ] as const) {
      page.go(tab);
      await page.shows(words);
      expect(page.document.querySelector('.vertical-tab-nav-item.is-active')?.getAttribute('href')).toBe(`#${tab}`);
    }
  });

  it('makes an account, shows its setup link one time with a QR code and a welcome sheet, and the link logs in', async () => {
    const page = await openPage(s);
    await page.logIn({ username: 'admin', password: ADMIN_PASSWORD });
    page.go('accounts');
    await page.click('Create account');
    await page.shows('New account');
    page.type('input[name="username"]', 'carl');
    page.type('input[name="author_name"]', 'Carl');
    page.type('input[name="vault"]', 'Notes');
    page.first<HTMLInputElement>('input[name="is_admin"]')!.checked = true;
    page.submit('form.setting-group');

    await page.shows('Setup link for carl, for the vault Notes');
    expect(page.document.querySelectorAll('.qr svg path')).toHaveLength(2);
    expect(page.document.querySelector('#sheet')?.textContent).toContain('Vault Collab for Carl');
    const link = page.first('.mod-setup-link code')?.textContent ?? '';
    expect(link).toMatch(/^obsidian:\/\/vault-collab-setup\?service=/);
    await page.click('Done');
    await page.lacks('Setup link for carl');

    await page.click('Log out');
    await page.logIn({ setup: 'not a link' });
    await page.shows('This is not a setup link and not the code of a setup link.');
    await page.logIn({ setup: link });
    await page.shows('carl · Vault Collab admin');
  });

  it('asks again before it ends a session, and the search hides the rows that do not contain its words', async () => {
    await s.session('anna', passwordOf('anna'), "Anna's phone", 'annaPhone');
    const page = await openPage(s);
    await page.logIn({ username: 'admin', password: ADMIN_PASSWORD });
    page.go('sessions');
    await page.shows("Anna's phone");

    page.type('input[type="search"]', 'phone anna');
    await until(() => page.row('Admin page') === undefined);
    expect(page.row("Anna's phone")).toBeDefined();

    const inRow = () => page.row("Anna's phone");
    await page.click('End', inRow);
    // After the first click, the button asks. A second click that is too early is a double click.
    page.later(CONFIRM_MIN_MS - 100);
    await page.click('End?', inRow);
    await wait(100);
    expect((await s.call('annaPhone', 'GET', '/me')).status).toBe(200);
    page.later(200);
    await page.click('End?', inRow);
    await page.lacks("Anna's phone");
    expect((await s.call('annaPhone', 'GET', '/me')).status).toBe(401);
  });

  it('connects a repo, verifies it, and makes it the repo of a new vault for a user', async () => {
    const remote = await s.newRemote('from-the-page');
    const page = await openPage(s);
    await page.logIn({ username: 'admin', password: ADMIN_PASSWORD });

    page.go('repos');
    await page.click('Connect a repo');
    page.type('input[name="url"]', remote);
    page.type('select[name="auth_kind"]', 'none');
    page.submit('form.setting-group');
    // The page verifies a repo without a credential immediately, and opens its panel.
    await page.shows('State: ok');

    page.go('vaults');
    await page.click('Create vault');
    page.type(
      'select[name="user"]',
      String(
        (await s.ok<{ id: number; username: string }[]>('admin', 'GET', '/admin/users')).find(
          (u) => u.username === 'anna',
        )!.id,
      ),
    );
    page.type('input[name="name"]', 'Trips');
    page.submit('form.setting-group');
    await page.shows('anna: Trips');

    const repoId = (await s.ok<{ repos: { id: number }[] }>('admin', 'GET', '/me')).repos[0]?.id;
    page.type('select[aria-label="Repo"]', String(repoId));
    await page.click('Set repo');
    page.later(CONFIRM_MIN_MS);
    await page.click('Set repo?');
    await page.shows(`${remote} · 0 shared folders`);
    // The panel of the repo stayed open on its page.
    page.go('repos');
    await page.shows('State: ok');
  });

  it('makes an invite, shows its code only until Done, and revokes it', async () => {
    const page = await openPage(s);
    await page.logIn({ username: 'admin', password: ADMIN_PASSWORD });
    page.go('invites');
    await page.shows('You make them under Accounts, one for each device.');
    page.type('input[aria-label="Invite for"]', 'for Dora');
    await page.click('Create invite');
    await page.shows('Invite code');
    const code = page.first('code')?.textContent ?? '';
    expect(code.length).toBeGreaterThan(20);
    await page.click('Done');
    await page.lacks(code);

    const inRow = () => page.row('for Dora');
    await page.click('Revoke', inRow);
    page.later(CONFIRM_MIN_MS);
    await page.click('Revoke?', inRow);
    await until(() => inRow()?.textContent?.includes('used') ?? false);
    expect(
      (
        await s.call(null, 'POST', '/register', {
          invite: code,
          username: 'dora',
          password: 'dora-password',
          author_name: 'D',
        })
      ).status,
    ).toBe(403);
  });
});

describe('the page Web pages', () => {
  const s = useService({
    people: ['anna', 'bob'],
    config: { maxSnapshotBytes: 5 * 1024 ** 2, snapshotQuotaBytes: 10 * 1024 ** 2 },
  });

  it('shows the limits, and the part of the quota that each user uses', async () => {
    for (const [who, size] of [
      ['anna', 4 * 1024 ** 2],
      ['bob', 2000],
    ] as const) {
      await s.ok(who, 'POST', '/snapshots', {
        size_bytes: size,
        expires_days: 7,
        share: { key: 'k'.repeat(43), title: 'Trip', path: null, vault_id: null },
      });
    }
    const page = await openPage(s);
    await page.logIn({ username: 'admin', password: ADMIN_PASSWORD });
    page.go('pages');
    await page.shows('One web page');
    expect(page.row('One web page')?.textContent).toContain('maximum 5 MiB');
    expect(page.row('All the web pages of one user')?.textContent).toContain('maximum 10 MiB');
    expect(page.row('anna')?.textContent).toBe('anna4.0 MiB of 10 MiB40 %');
    expect(page.row('bob')?.textContent).toBe('bob2 KiB of 10 MiB0 %');
    // The two pages are not complete.
    await page.shows('There are no web pages.');

    // A lower quota does not delete pages.
    s.config.snapshotQuotaBytes = 2 * 1024 ** 2;
    const later = await openPage(s);
    await later.logIn({ username: 'admin', password: ADMIN_PASSWORD });
    later.go('pages');
    await later.shows('One web page');
    expect(later.row('anna')?.querySelector('.mod-warning')?.textContent).toBe('4.0 MiB of 2 MiB');

    s.config.snapshotQuotaBytes = 0;
    const off = await openPage(s);
    await off.logIn({ username: 'admin', password: ADMIN_PASSWORD });
    off.go('pages');
    await off.shows('web pages are off');
  });
});

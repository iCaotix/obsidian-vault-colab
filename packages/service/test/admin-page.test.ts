import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';
import { adminPage } from '../src/admin-page.ts';
import { ADMIN_PASSWORD, passwordOf, type Service, until, useService } from './service.ts';

// The admin page in a browser: the bundle the service serves, run in jsdom,
// its requests answered by the block's service. Each test opens the page
// anew, logged out, and uses it as a person would: typing, clicking, and
// waiting for what it shows.

const windows: JSDOM[] = [];

afterEach(() => {
  for (const dom of windows.splice(0)) dom.window.close();
});

/** The second click of a confirming button counts only half a second after the first. */
const CONFIRM_MIN_MS = 500;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function openPage(s: Service) {
  const html = await (await s.app.request('/admin')).text();
  const script = await (await s.app.request('/admin/main.js')).text();
  const dom = new JSDOM(html, {
    url: 'https://colab.example/admin',
    pretendToBeVisual: true,
    runScripts: 'outside-only',
  });
  windows.push(dom);
  const w = dom.window;
  w.fetch = ((path: string, init?: RequestInit) => Promise.resolve(s.app.request(path, init))) as typeof fetch;
  // Not in jsdom.
  w.HTMLElement.prototype.scrollIntoView = () => {};
  // The page's clock, which the test moves on: a confirming button's second click depends on it.
  let clock = Date.now();
  w.Date.now = () => clock;
  w.eval(script);
  const d = w.document;

  // What a person sees: nothing inside a hidden element, such as the pages not on show.
  const shown = (node: Element) => node.closest('[hidden]') === null;
  const visibleText = (node: Node): string =>
    node.nodeType === w.Node.TEXT_NODE
      ? (node.textContent ?? '')
      : node instanceof w.Element && node.hasAttribute('hidden')
        ? ''
        : [...node.childNodes].map(visibleText).join('');
  const text = () => visibleText(d.body);
  /** The first shown element that `selector` matches. */
  const first = <T extends Element>(selector: string) => [...d.querySelectorAll<T>(selector)].find(shown);
  const buttons = (within: ParentNode = d) => [...within.querySelectorAll('button')].filter(shown);
  /** The shown setting row whose text has `words`. */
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
    /** A button by its label, once the page has it; within a row when given. */
    async button(label: string, within?: () => ParentNode | undefined): Promise<HTMLButtonElement> {
      const find = () => buttons(within?.() ?? d).find((b) => b.textContent?.trim() === label);
      const found = await until(() => find() !== undefined);
      expect(found, `a button "${label}"; the page shows: ${text().slice(0, 600)}`).toBe(true);
      return find()!;
    },
    async click(label: string, within?: () => ParentNode | undefined) {
      (await page.button(label, within)).click();
    },
    /** A field's value, as typing sets it. */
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
    /** The page's clock moves on by `ms`; nothing else waits. */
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
  it('leaves no esbuild process running once the page is bundled', () => {
    expect(adminPage().script.byteLength).toBeGreaterThan(0);
    // buildSync's worker and its process would hold over 100 MiB for as long as the service runs.
    const children = execFileSync('ps', ['-A', '-o', 'ppid=,command='])
      .toString()
      .split('\n')
      .filter((line) => line.trim().split(' ')[0] === String(process.pid));
    expect(children.filter((line) => line.includes('esbuild --service'))).toEqual([]);
  });

  it("takes each icon from its own module, never lucide-preact's index of all of them", () => {
    // The index makes esbuild parse 2000 icons: 200 MiB at startup in a 256 MiB container.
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

  it('keeps anyone but an admin out, and draws every page from the sidebar', async () => {
    const page = await openPage(s);
    await page.logIn({ username: 'anna', password: passwordOf('anna') });
    await page.shows('This page is for the admin only.');
    await page.logIn({ username: 'admin', password: ADMIN_PASSWORD });
    await page.shows('admin · Vault Colab admin');

    for (const [tab, words] of [
      ['status', 'Saves at night'],
      ['activity', 'admin logged in on Admin page'],
      ['accounts', 'logs in with a password'],
      ['invites', 'Made under Accounts, one per device.'],
      ['sessions', 'Admin page (this page)'],
      ['vaults', 'No vaults.'],
      ['repos', 'No repos.'],
      ['shares', 'Nothing is shared.'],
      ['peers', 'Join another service'],
      ['password', 'New password again'],
    ] as const) {
      page.go(tab);
      await page.shows(words);
      expect(page.document.querySelector('.vertical-tab-nav-item.is-active')?.getAttribute('href')).toBe(`#${tab}`);
    }
  });

  it('creates an account, shows its setup link once with a QR code and welcome sheet, and the link logs it in', async () => {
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
    expect(page.document.querySelector('#sheet')?.textContent).toContain('Vault Colab for Carl');
    const link = page.first('.mod-setup-link code')?.textContent ?? '';
    expect(link).toMatch(/^obsidian:\/\/vault-colab-setup\?service=/);
    await page.click('Done');
    await page.lacks('Setup link for carl');

    await page.click('Log out');
    await page.logIn({ setup: 'not a link' });
    await page.shows('That is not a setup link, nor the code of one.');
    await page.logIn({ setup: link });
    await page.shows('carl · Vault Colab admin');
  });

  it('asks again before ending a session, and the search hides the rows that lack its words', async () => {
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
    // Armed, it asks; a second click within half a second is taken for a double click.
    page.later(CONFIRM_MIN_MS - 100);
    await page.click('End?', inRow);
    await wait(100);
    expect((await s.call('annaPhone', 'GET', '/me')).status).toBe(200);
    page.later(200);
    await page.click('End?', inRow);
    await page.lacks("Anna's phone");
    expect((await s.call('annaPhone', 'GET', '/me')).status).toBe(401);
  });

  it('connects a repo, verifies it, and sets it as the repo of a vault made for someone', async () => {
    const remote = await s.newRemote('from-the-page');
    const page = await openPage(s);
    await page.logIn({ username: 'admin', password: ADMIN_PASSWORD });

    page.go('repos');
    await page.click('Connect a repo');
    page.type('input[name="url"]', remote);
    page.type('select[name="auth_kind"]', 'none');
    page.submit('form.setting-group');
    // A repo without a credential is verified at once, and its panel opens.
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
    // The repo's panel stayed open on its page meanwhile.
    page.go('repos');
    await page.shows('State: ok');
  });

  it('makes an invite, whose code it shows only until Done, and revokes it', async () => {
    const page = await openPage(s);
    await page.logIn({ username: 'admin', password: ADMIN_PASSWORD });
    page.go('invites');
    await page.shows('Made under Accounts, one per device.');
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

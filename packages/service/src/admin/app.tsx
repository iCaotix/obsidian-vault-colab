import {
  type AdminInviteInfo,
  type AdminOverview,
  type AdminSessionInfo,
  type AdminSetupLinkInfo,
  type AdminStatus,
  type AdminUserInfo,
  type AuditEntry,
  type FederationAbout,
  type LoginRequest,
  type LoginResponse,
  type MeResponse,
  type PeerInfo,
  parseSetupLink,
  type SetupLinkInfo,
  type SetupRequest,
} from '@vault-colab/shared';
import type { LucideIcon } from 'lucide-preact';
import type { JSX } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { api, loggedIn, onSessionEnd, setToken } from './api.ts';
import {
  FolderSymlink,
  Gauge,
  GitBranch,
  History,
  KeyRound,
  LogOut,
  MonitorSmartphone,
  Network,
  Search,
  UserPlus,
  Users,
  Vault,
} from './icons.ts';
import { AccountsPage } from './pages/accounts.tsx';
import { ActivityPage } from './pages/activity.tsx';
import { InvitesPage } from './pages/invites.tsx';
import { PasswordPage } from './pages/password.tsx';
import { PeersPage } from './pages/peers.tsx';
import { ReposPage } from './pages/repos.tsx';
import { SessionsPage } from './pages/sessions.tsx';
import { SharesPage } from './pages/shares.tsx';
import { StatusPage } from './pages/status.tsx';
import { VaultsPage } from './pages/vaults.tsx';
import { usePrintReset, WelcomeSheet } from './setup.tsx';
import { App, type AppActions, Filter, Row, useApp } from './ui.tsx';

// The admin page (design doc: Accounts, admin page), with the layout of the
// Obsidian settings: a sidebar of pages, and groups of setting rows. This
// module does the login and the logout. It also loads the answers of the
// service for all the pages. After each action, it loads all of them again.

/** All the data that the pages show, from the service. */
interface Answers {
  mine: MeResponse;
  status: AdminStatus;
  invites: AdminInviteInfo[];
  setupLinks: AdminSetupLinkInfo[];
  users: AdminUserInfo[];
  sessions: AdminSessionInfo[];
  overview: AdminOverview;
  peers: PeerInfo[];
  about: FederationAbout;
  audit: AuditEntry[];
}

async function load(): Promise<Answers> {
  const [mine, status, invites, setupLinks, users, sessions, overview, peers, about, audit] = await Promise.all([
    api<MeResponse>('GET', '/me'),
    api<AdminStatus>('GET', '/admin/status'),
    api<AdminInviteInfo[]>('GET', '/admin/invites'),
    api<AdminSetupLinkInfo[]>('GET', '/admin/setup-links'),
    api<AdminUserInfo[]>('GET', '/admin/users'),
    api<AdminSessionInfo[]>('GET', '/admin/sessions'),
    api<AdminOverview>('GET', '/admin/overview'),
    api<PeerInfo[]>('GET', '/admin/peers'),
    api<FederationAbout>('GET', '/federation/v1/about'),
    api<AuditEntry[]>('GET', '/admin/audit'),
  ]);
  return { mine, status, invites, setupLinks, users, sessions, overview, peers, about, audit };
}

// --- the pages in the sidebar -------------------------------------------------------------

type Tab =
  | 'status'
  | 'activity'
  | 'accounts'
  | 'invites'
  | 'sessions'
  | 'vaults'
  | 'repos'
  | 'shares'
  | 'peers'
  | 'password';

const GROUPS: { title: string; tabs: [Tab, string, LucideIcon][] }[] = [
  {
    title: 'Service',
    tabs: [
      ['status', 'Status', Gauge],
      ['activity', 'Activity', History],
    ],
  },
  {
    title: 'People',
    tabs: [
      ['accounts', 'Accounts', Users],
      ['invites', 'Invites and setup links', UserPlus],
      ['sessions', 'Sessions', MonitorSmartphone],
    ],
  },
  {
    title: 'Notes',
    tabs: [
      ['vaults', 'Vaults', Vault],
      ['repos', 'Repos', GitBranch],
      ['shares', 'Shares', FolderSymlink],
    ],
  },
  { title: 'Federation', tabs: [['peers', 'Peers', Network]] },
];
const TABS = new Set<string>([...GROUPS.flatMap((g) => g.tabs.map(([id]) => id)), 'password']);

/** The page in the address, or Status. */
function useTab(): Tab {
  const read = () => {
    const wanted = location.hash.slice(1);
    return (TABS.has(wanted) ? wanted : 'status') as Tab;
  };
  const [tab, setTab] = useState(read);
  useEffect(() => {
    const changed = () => setTab(read());
    window.addEventListener('hashchange', changed);
    return () => window.removeEventListener('hashchange', changed);
  }, []);
  return tab;
}

function NavItem({ tab, title, icon: Icon, active }: { tab: Tab; title: string; icon: LucideIcon; active: Tab }) {
  return (
    <a class={`vertical-tab-nav-item${tab === active ? ' is-active' : ''}`} href={`#${tab}`}>
      <span class="vertical-tab-nav-item-icon">
        <Icon class="svg-icon" />
      </span>
      {title}
    </a>
  );
}

// --- the page after the login -------------------------------------------------------------

function AdminApp(props: {
  answers: Answers | null;
  setupLink: SetupLinkInfo | null;
  onSetupDone: () => void;
  onLogout: () => void;
}) {
  const { me } = useApp();
  const tab = useTab();
  // The search belongs to the page on which the user typed it. A different page starts without a filter.
  const [search, setSearch] = useState({ tab, text: '' });
  const filter = search.tab === tab ? search.text : '';
  const words = useMemo(() => filter.trim().toLowerCase().split(/\s+/).filter(Boolean), [filter]);
  const content = useRef<HTMLElement>(null);
  // A different page starts at its top. On a narrow screen, its name scrolls into view in the row of pages.
  useLayoutEffect(() => {
    if (content.current) content.current.scrollTop = 0;
    document.querySelector('.vertical-tab-nav-item.is-active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [tab]);

  const a = props.answers;
  // The app draws all the pages, but shows only the selected one. Thus an open
  // panel or an incomplete form stays on the other pages, as in the settings
  // window.
  const pages: Record<Tab, JSX.Element> | null = a
    ? {
        status: <StatusPage status={a.status.service} />,
        activity: <ActivityPage audit={a.audit} />,
        accounts: (
          <AccountsPage
            users={a.users}
            vaults={a.overview.vaults}
            setupLink={props.setupLink}
            onSetupDone={props.onSetupDone}
          />
        ),
        invites: <InvitesPage invites={a.invites} setupLinks={a.setupLinks} />,
        sessions: <SessionsPage sessions={a.sessions} />,
        vaults: <VaultsPage vaults={a.overview.vaults} ownRepos={a.mine.repos} users={a.users} />,
        repos: <ReposPage repos={a.overview.repos} healths={a.status.repos} ownRepos={a.mine.repos} users={a.users} />,
        shares: <SharesPage shares={a.overview.shares} />,
        peers: <PeersPage peers={a.peers} about={a.about} />,
        password: <PasswordPage hasPassword={Boolean(a.users.find((u) => u.username === me)?.has_password)} />,
      }
    : null;

  return (
    <div class="app">
      <nav class="vertical-tab-header" aria-label="Pages">
        <div class="search-input-container">
          <span class="search-icon">
            <Search class="svg-icon" />
          </span>
          <input
            type="search"
            placeholder="Search this page…"
            autocomplete="off"
            aria-label="Search this page"
            value={filter}
            onInput={(e) => setSearch({ tab, text: e.currentTarget.value })}
          />
        </div>
        <div class="vertical-tab-header-scroll">
          {GROUPS.map((g) => (
            <div class="vertical-tab-header-group" key={g.title}>
              <div class="vertical-tab-header-group-title">{g.title}</div>
              {g.tabs.map(([id, title, icon]) => (
                <NavItem key={id} tab={id} title={title} icon={icon} active={tab} />
              ))}
            </div>
          ))}
        </div>
        <div class="vertical-tab-header-group mod-bottom">
          <div class="vertical-tab-header-group-title">{`${me} · Vault Colab admin`}</div>
          <NavItem tab="password" title="Your password" icon={KeyRound} active={tab} />
          <button type="button" class="vertical-tab-nav-item" onClick={props.onLogout}>
            <span class="vertical-tab-nav-item-icon">
              <LogOut class="svg-icon" />
            </span>
            Log out
          </button>
        </div>
      </nav>
      <main class="vertical-tab-content" ref={content}>
        {pages
          ? Object.entries(pages).map(([id, page]) => (
              <section key={id} hidden={id !== tab}>
                <Filter.Provider value={id === tab ? words : []}>{page}</Filter.Provider>
              </section>
            ))
          : null}
      </main>
    </div>
  );
}

// --- the login ----------------------------------------------------------------------------

/** The login. It shows `message` until the next attempt. A new message comes with a new Login (its key). */
function Login(props: { message: string; onToken: (token: string) => void }) {
  const [error, setError] = useState(props.message);
  const submit = async (e: Event & { currentTarget: HTMLFormElement }) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const text = (name: string) => String(form.get(name) ?? '');
    setError('');
    const setup = text('setup').trim();
    if (!setup && (!text('username') || !text('password'))) {
      setError('Enter a username and a password, or a setup link.');
      return;
    }
    const parsed = setup ? parseSetupLink(setup) : null;
    if (setup && !parsed) {
      setError('This is not a setup link and not the code of a setup link.');
      return;
    }
    try {
      const res = parsed
        ? await api<LoginResponse>('POST', '/setup', { code: parsed.code, device_name: DEVICE } satisfies SetupRequest)
        : await api<LoginResponse>('POST', '/login', {
            username: text('username'),
            password: text('password'),
            device_name: DEVICE,
          } satisfies LoginRequest);
      props.onToken(res.token);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  return (
    <div class="modal-container">
      <form class="modal" onSubmit={submit}>
        <div class="modal-title">Vault Colab admin</div>
        <div class="setting-items">
          <Row name="Username">
            <input name="username" autocomplete="username" />
          </Row>
          <Row name="Password">
            <input name="password" type="password" autocomplete="current-password" />
          </Row>
          <Row name="Setup link" desc="For an account without a password.">
            <input name="setup" autocomplete="off" placeholder="obsidian://vault-colab-setup?…" />
          </Row>
        </div>
        <p class="mod-error" role="alert">
          {error}
        </p>
        <div class="modal-button-container">
          <button type="submit" class="mod-cta">
            Log in
          </button>
        </div>
      </form>
    </div>
  );
}

/** The device name of the session, for Sessions and Activity. */
const DEVICE = 'Admin page';

// --- notices --------------------------------------------------------------------------------

interface Notice {
  id: number;
  text: string;
  isError: boolean;
}

let nextNotice = 0;

// --- the page -----------------------------------------------------------------------------

export function Root() {
  /** The username of the logged-in admin, or null while the login shows. */
  const [me, setMe] = useState<string | null>(null);
  /** The reason for the login, and a counter. Thus each login gets a new Login component. */
  const [login, setLogin] = useState({ message: '', shown: 0 });
  const [answers, setAnswers] = useState<Answers | null>(null);
  const [setupLink, setSetupLink] = useState<SetupLinkInfo | null>(null);
  const [notices, setNotices] = useState<Notice[]>([]);
  usePrintReset();

  const notify = useCallback((text: string, isError = false) => {
    const id = nextNotice++;
    setNotices((list) => [...list, { id, text, isError }]);
    setTimeout(() => setNotices((list) => list.filter((n) => n.id !== id)), isError ? 10_000 : 5_000);
  }, []);

  const showLogin = useCallback((message = '') => {
    setToken(null);
    setMe(null);
    setAnswers(null);
    setSetupLink(null);
    setLogin((l) => ({ message, shown: l.shown + 1 }));
  }, []);

  /** If there is a session, continue to the page, but only for an admin. */
  const start = useCallback(async () => {
    const info = await api<MeResponse>('GET', '/me');
    if (!info.user.is_admin) {
      await api('POST', '/logout').catch(() => {});
      showLogin('This page is only for the admin.');
      return;
    }
    setMe(info.user.username);
  }, [showLogin]);

  // If this tab has a session, it continues, for an admin. Without a session, the login already shows.
  useEffect(() => {
    onSessionEnd(showLogin);
    if (loggedIn()) start().catch(() => showLogin());
  }, []);

  const refresh = useCallback(async () => setAnswers(await load()), []);
  const actions: AppActions = useMemo(
    () => ({
      refresh,
      notify,
      me: me ?? '',
      showSetup: (link) => {
        setSetupLink(link);
        if (location.hash !== '#accounts') location.hash = '#accounts';
      },
    }),
    [refresh, notify, me],
  );

  useEffect(() => {
    if (me) refresh().catch((err: Error) => notify(err.message, true));
  }, [me]);

  const logout = async () => {
    await api('POST', '/logout').catch(() => {});
    showLogin();
  };

  return (
    <App.Provider value={actions}>
      {me ? (
        <AdminApp answers={answers} setupLink={setupLink} onSetupDone={() => setSetupLink(null)} onLogout={logout} />
      ) : (
        <Login
          key={login.shown}
          message={login.message}
          onToken={(token) => {
            setToken(token);
            start().catch((err: Error) => showLogin(err.message));
          }}
        />
      )}
      <div class="notice-container" role="status" aria-live="polite">
        {notices.map((n) => (
          <button
            type="button"
            key={n.id}
            class={n.isError ? 'notice mod-error' : 'notice'}
            onClick={() => setNotices((list) => list.filter((x) => x.id !== n.id))}
          >
            {n.text}
          </button>
        ))}
      </div>
      {setupLink ? <WelcomeSheet link={setupLink} /> : null}
    </App.Provider>
  );
}

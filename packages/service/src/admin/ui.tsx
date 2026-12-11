import type { SetupLinkInfo } from '@vault-colab/shared';
import { ChevronsUpDown } from 'lucide-preact';
import {
  type ComponentChildren,
  createContext,
  type InputHTMLAttributes,
  isValidElement,
  type JSX,
  type SelectHTMLAttributes,
} from 'preact';
import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { LOGGED_OUT } from './api.ts';

// The parts every page is made of, as Obsidian's settings: setting rows and
// their groups, dropdowns, toggles, buttons and panels; and what the pages
// share: refreshing, notices, the setup link on show, and the sidebar's search.

// --- what the pages share ----------------------------------------------------------

export interface AppActions {
  /** Every page again, from the service's answers. */
  refresh(): Promise<void>;
  /** A notice at the top right that goes by itself, or on a click. */
  notify(text: string, isError?: boolean): void;
  /** Show a new setup link once, with its QR code and welcome sheet. */
  showSetup(link: SetupLinkInfo): void;
  /** The admin's own username. */
  me: string;
}

export const App = createContext<AppActions | null>(null);

export function useApp(): AppActions & { showError(err: unknown): void } {
  const app = useContext(App);
  if (!app) throw new Error('useApp outside the app');
  return {
    ...app,
    // An error as a notice; a session that ended shows the login instead.
    showError: (err) => {
      const message = err instanceof Error ? err.message : String(err);
      if (message !== LOGGED_OUT) app.notify(message, true);
    },
  };
}

/** The sidebar's search, as lower-case words: rows of the page that lack one are hidden. */
export const Filter = createContext<string[]>([]);

// --- setting rows ------------------------------------------------------------------

/** A description line in the colour of an error. */
export function Warning({ children }: { children: ComponentChildren }) {
  return <div class="setting-item-description mod-warning">{children}</div>;
}

type Line = ComponentChildren;

/**
 * One setting row: a name, a description (one line, or a list of lines; a
 * Warning stays as it is), and its controls on the right. The sidebar's
 * search hides it when its text lacks a word, outside forms.
 */
export function Row(props: { name: ComponentChildren; desc?: Line | Line[]; children?: ComponentChildren }) {
  const words = useContext(Filter);
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const text = (node.textContent ?? '').toLowerCase();
    node.hidden = !words.every((w) => text.includes(w));
  });
  const lines = (Array.isArray(props.desc) ? props.desc : [props.desc]).filter(
    (d) => d !== null && d !== undefined && d !== '' && d !== false,
  );
  return (
    <div class="setting-item" ref={ref}>
      <div class="setting-item-info">
        <div class="setting-item-name">{props.name}</div>
        {lines.map((line) =>
          isValidElement(line) && line.type === Warning ? line : <div class="setting-item-description">{line}</div>,
        )}
      </div>
      <div class="setting-item-control">{props.children}</div>
    </div>
  );
}

/** Rows as one group of setting items, or a quiet line when there are none. */
export function Items({ children, empty }: { children: JSX.Element[]; empty: string }) {
  return (
    <div class="setting-items">
      {children.length > 0 ? (
        children
      ) : (
        <div class="setting-item mod-empty">
          <div class="setting-item-description">{empty}</div>
        </div>
      )}
    </div>
  );
}

/** A group's heading row: its title, and controls on the right. */
export function Heading({ title, children }: { title: ComponentChildren; children?: ComponentChildren }) {
  return (
    <div class="setting-item setting-item-heading">
      <div class="setting-item-name">{title}</div>
      <div class="setting-item-control">{children}</div>
    </div>
  );
}

/** A group of settings: a heading, a description, its rows. */
export function Group(props: {
  title: ComponentChildren;
  controls?: ComponentChildren;
  desc?: ComponentChildren;
  children?: ComponentChildren;
}) {
  return (
    <div class="setting-group">
      <Heading title={props.title}>{props.controls}</Heading>
      {props.desc ? <p class="setting-group-description">{props.desc}</p> : null}
      {props.children}
    </div>
  );
}

/**
 * A form as a group of settings, with its buttons in the heading. The
 * sidebar's search leaves its rows alone.
 */
export function FormGroup(props: {
  title: string;
  submit: string;
  onSubmit: (form: FormData, node: HTMLFormElement) => unknown;
  onCancel?: () => void;
  /** The submit button as the page's call to action. */
  cta?: boolean;
  desc?: ComponentChildren;
  children: ComponentChildren;
}) {
  return (
    <form
      class="setting-group"
      onSubmit={(e) => {
        e.preventDefault();
        props.onSubmit(new FormData(e.currentTarget), e.currentTarget);
      }}
    >
      <Heading title={props.title}>
        {props.onCancel ? (
          <button type="button" onClick={props.onCancel}>
            Cancel
          </button>
        ) : null}
        <button type="submit" class={props.cta ? 'mod-cta' : ''}>
          {props.submit}
        </button>
      </Heading>
      {props.desc ? <p class="setting-group-description">{props.desc}</p> : null}
      <Filter.Provider value={[]}>
        <div class="setting-items">{props.children}</div>
      </Filter.Provider>
    </form>
  );
}

/** A form's text field as a setting row. */
export function Field(props: { name: string; label: string; desc?: string } & InputHTMLAttributes) {
  const { label, desc, ...input } = props;
  return (
    <Row name={label} desc={desc}>
      <input autocomplete="off" {...input} />
    </Row>
  );
}

/** A state, coloured as Obsidian colours success and errors. */
const GOOD = new Set(['ok', 'active', 'open']);
const BAD = new Set(['disabled', 'no_push', 'unreachable', 'broken', 'expired', 'ended', 'revoked']);

export function State({ of }: { of: string }) {
  return <span class={`state${GOOD.has(of) ? ' mod-good' : BAD.has(of) ? ' mod-bad' : ''}`}>{of}</span>;
}

// --- controls ------------------------------------------------------------------------

/** A select in Obsidian's dropdown look: plain text, and its chevrons on a round button. */
export function Dropdown(props: SelectHTMLAttributes) {
  return (
    <span class="dropdown">
      <select {...props} />
      <span class="dropdown-icon">
        <ChevronsUpDown class="svg-icon" />
      </span>
    </span>
  );
}

/** A toggle, as Obsidian's: a checkbox in a sliding track. */
export function Toggle(props: {
  label: string;
  name?: string;
  checked?: boolean;
  disabled?: boolean;
  onChange?: (checked: boolean) => void;
}) {
  const { onChange } = props;
  return (
    <label class="checkbox-container" aria-label={props.label}>
      <input
        type="checkbox"
        name={props.name}
        checked={props.checked}
        disabled={props.disabled}
        onChange={onChange ? (e) => onChange(e.currentTarget.checked) : undefined}
      />
    </label>
  );
}

/**
 * The second click of a confirming button has to come at least this long
 * after the first, so a double click never acts, and rows that move up after
 * an action never take a stray click for one of their own; after the longer
 * time the button asks again.
 */
const CONFIRM_MIN_MS = 500;
const CONFIRM_MAX_MS = 4000;

/**
 * A button that runs `action` and then refreshes every page. With
 * `confirm`, the first click only asks ("End?") and a second one acts:
 * ending, disabling and revoking take one deliberate click more.
 */
export function Action(props: { label: string; action: () => unknown; cls?: string; confirm?: boolean }) {
  const { refresh, showError } = useApp();
  const [armedAt, setArmedAt] = useState(0);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (armedAt === 0) return;
    const timer = setTimeout(() => setArmedAt(0), CONFIRM_MAX_MS);
    return () => clearTimeout(timer);
  }, [armedAt]);
  const click = async () => {
    if (props.confirm && armedAt === 0) {
      setArmedAt(Date.now());
      return;
    }
    if (props.confirm && Date.now() - armedAt < CONFIRM_MIN_MS) return;
    setArmedAt(0);
    setBusy(true);
    try {
      await props.action();
      await refresh();
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  };
  const armed = armedAt !== 0;
  return (
    <button
      type="button"
      class={[props.cls, armed ? 'armed' : ''].filter(Boolean).join(' ')}
      disabled={busy}
      onClick={click}
    >
      {armed ? `${props.label}?` : props.label}
    </button>
  );
}

/** A panel below a list: a heading with Close, and its rows. */
export function Panel(props: { title: string; onClose: () => void; children: ComponentChildren }) {
  return (
    <div class="setting-group">
      <Heading title={props.title}>
        <button type="button" onClick={props.onClose}>
          Close
        </button>
      </Heading>
      <div class="setting-items">{props.children}</div>
    </div>
  );
}

/** A row's Manage button, which opens its panel below the list, or Close when it is open. */
export function Manage({ open, onClick }: { open: boolean; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick}>
      {open ? 'Close' : 'Manage'}
    </button>
  );
}

/** Copies text, as the Copy buttons do. */
export const copy = (text: string) => navigator.clipboard.writeText(text);

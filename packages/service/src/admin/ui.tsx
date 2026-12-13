import type { SetupLinkInfo } from '@vault-colab/shared';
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
import { ChevronsUpDown } from './icons.ts';

// The components of all the pages, in the style of the Obsidian settings: rows
// and their groups, dropdowns, toggles, buttons and panels. This file also has
// the functions that the pages share: refresh, notices, the current setup link,
// and the search in the sidebar.

// --- the functions that the pages share --------------------------------------------

export interface AppActions {
  /** Loads all the pages again from the service. */
  refresh(): Promise<void>;
  /** A notice at the top right. It goes away automatically or after a click. */
  notify(text: string, isError?: boolean): void;
  /** Shows a new setup link one time, with its QR code and its welcome sheet. */
  showSetup(link: SetupLinkInfo): void;
  /** The username of the admin. */
  me: string;
}

export const App = createContext<AppActions | null>(null);

export function useApp(): AppActions & { showError(err: unknown): void } {
  const app = useContext(App);
  if (!app) throw new Error('useApp must be inside the app');
  return {
    ...app,
    // Shows an error as a notice. If the session ended, the login shows.
    showError: (err) => {
      const message = err instanceof Error ? err.message : String(err);
      if (message !== LOGGED_OUT) app.notify(message, true);
    },
  };
}

/**
 * The text of the sidebar search, as lower-case words. Rows of the page that do
 * not contain all the words are hidden.
 */
export const Filter = createContext<string[]>([]);

// --- setting rows ------------------------------------------------------------------

/** A line of a description, in the color of an error. */
export function Warning({ children }: { children: ComponentChildren }) {
  return <div class="setting-item-description mod-warning">{children}</div>;
}

type Line = ComponentChildren;

/**
 * One setting row: a name, a description and its controls on the right. The
 * description is one line or a list of lines, and a Warning does not change.
 * The sidebar search hides the row if its text does not contain all the words.
 * This does not apply in forms.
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

/** Rows as one group of settings, or a line in a dim color if there are none. */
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

/** The heading row of a group: its title, and its controls on the right. */
export function Heading({ title, children }: { title: ComponentChildren; children?: ComponentChildren }) {
  return (
    <div class="setting-item setting-item-heading">
      <div class="setting-item-name">{title}</div>
      <div class="setting-item-control">{children}</div>
    </div>
  );
}

/** A group of settings: a heading, a description and its rows. */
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
 * A form as a group of settings, with its buttons in the heading. The sidebar
 * search does not hide its rows.
 */
export function FormGroup(props: {
  title: string;
  submit: string;
  onSubmit: (form: FormData, node: HTMLFormElement) => unknown;
  onCancel?: () => void;
  /** Shows the submit button as the primary button of the page. */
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

/** The text field of a form as a setting row. */
export function Field(props: { name: string; label: string; desc?: string } & InputHTMLAttributes) {
  const { label, desc, ...input } = props;
  return (
    <Row name={label} desc={desc}>
      <input autocomplete="off" {...input} />
    </Row>
  );
}

/** A state, in the colors of Obsidian for success and errors. */
const GOOD = new Set(['ok', 'active', 'open']);
const BAD = new Set(['disabled', 'no_push', 'unreachable', 'broken', 'expired', 'ended', 'revoked']);

export function State({ of }: { of: string }) {
  return <span class={`state${GOOD.has(of) ? ' mod-good' : BAD.has(of) ? ' mod-bad' : ''}`}>{of}</span>;
}

// --- controls ------------------------------------------------------------------------

/** A select in the style of the Obsidian dropdown: text, and an arrow icon on a round button. */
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

/** A toggle in the style of Obsidian: a checkbox in a track. */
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
 * The minimum and maximum time between the first and the second click of a
 * button with a confirmation. Because of the minimum time, a double click has
 * no effect. Rows can also move up after an action, and an accidental click on
 * them then has no effect. After the maximum time, the button asks again.
 */
const CONFIRM_MIN_MS = 500;
const CONFIRM_MAX_MS = 4000;

/**
 * A button that runs `action` and then loads all the pages again. With
 * `confirm`, the first click only asks ("End?"), and a second click does the
 * action. This is for actions that end, disable or revoke an item.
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

/** The Manage button of a row, which opens its panel below the list. When the panel is open, it is a Close button. */
export function Manage({ open, onClick }: { open: boolean; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick}>
      {open ? 'Close' : 'Manage'}
    </button>
  );
}

/** Copies text, for the Copy buttons. */
export const copy = (text: string) => navigator.clipboard.writeText(text);

import type { SetupLinkInfo } from '@vault-collab/shared';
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

// The components of all the pages, in the style of the Obsidian settings, and the
// functions that the pages share.

// --- the functions that the pages share --------------------------------------------

export interface AppActions {
  refresh(): Promise<void>;
  notify(text: string, isError?: boolean): void;
  showSetup(link: SetupLinkInfo): void;
  me: string;
}

export const App = createContext<AppActions | null>(null);

export function useApp(): AppActions & { showError(err: unknown): void } {
  const app = useContext(App);
  if (!app) throw new Error('useApp must be inside the app');
  return {
    ...app,
    showError: (err) => {
      const message = err instanceof Error ? err.message : String(err);
      if (message !== LOGGED_OUT) app.notify(message, true);
    },
  };
}

/** The sidebar search, as lower-case words. Rows that do not contain all the words are hidden. */
export const Filter = createContext<string[]>([]);

// --- setting rows ------------------------------------------------------------------

export function Warning({ children }: { children: ComponentChildren }) {
  return <div class="setting-item-description mod-warning">{children}</div>;
}

type Line = ComponentChildren;

/** The sidebar search hides the row if its text does not contain all the words. This does not apply in forms. */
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

export function Heading({ title, children }: { title: ComponentChildren; children?: ComponentChildren }) {
  return (
    <div class="setting-item setting-item-heading">
      <div class="setting-item-name">{title}</div>
      <div class="setting-item-control">{children}</div>
    </div>
  );
}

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

/** The sidebar search does not hide its rows. */
export function FormGroup(props: {
  title: string;
  submit: string;
  onSubmit: (form: FormData, node: HTMLFormElement) => unknown;
  onCancel?: () => void;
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

export function Field(props: { name: string; label: string; desc?: string } & InputHTMLAttributes) {
  const { label, desc, ...input } = props;
  return (
    <Row name={label} desc={desc}>
      <input autocomplete="off" {...input} />
    </Row>
  );
}

/** The states in the colors of Obsidian for success and errors. */
const GOOD = new Set(['ok', 'active', 'open']);
const BAD = new Set(['disabled', 'no_push', 'unreachable', 'broken', 'expired', 'ended', 'revoked']);

export function State({ of }: { of: string }) {
  return <span class={`state${GOOD.has(of) ? ' mod-good' : BAD.has(of) ? ' mod-bad' : ''}`}>{of}</span>;
}

// --- controls ------------------------------------------------------------------------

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
 * The second click of a confirmation must come between these times. Because of
 * the minimum time, a double click has no effect. Rows can also move up after an
 * action, and an accidental click on them then has no effect.
 */
const CONFIRM_MIN_MS = 500;
const CONFIRM_MAX_MS = 4000;

/** With `confirm`, the first click only asks ("End?"), and a second click does the action. */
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

export function Manage({ open, onClick }: { open: boolean; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick}>
      {open ? 'Close' : 'Manage'}
    </button>
  );
}

export const copy = (text: string) => navigator.clipboard.writeText(text);

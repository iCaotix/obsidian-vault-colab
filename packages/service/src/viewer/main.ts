import { gcm } from '@noble/ciphers/aes.js';
import { type GcmDecrypt, openSnapshot, SnapshotError } from '@vault-collab/shared';

// The script of the viewer page (docs/design/web-pages.md, The viewer page). It
// reads the key after # in the address, gets the encrypted file, decrypts it,
// and shows it in the sandboxed frame. The key never goes to the service.

/** On plain HTTP, the browser has no WebCrypto. Then the viewer decrypts in JavaScript. */
const decryptInScript: GcmDecrypt = (key, iv, additionalData, data) => gcm(key, iv, additionalData).decrypt(data);

const TEXTS = {
  en: {
    loading: 'Loading…',
    noKey: 'The link is not complete. Copy the full link, with the part after #.',
    gone: 'This page is not available. Its owner deleted it, or its time ended.',
    wrongKey: 'This page cannot be opened. The link is not correct.',
    busy: 'Too many requests. Wait a minute, then load the page again.',
    failed: 'This page cannot be loaded now. Try again later.',
    oldBrowser: 'This browser cannot open the page. Use a newer browser.',
  },
  de: {
    loading: 'Wird geladen…',
    noKey: 'Der Link ist nicht vollständig. Kopiere den ganzen Link, mit dem Teil nach #.',
    gone: 'Diese Seite ist nicht verfügbar. Ihr Besitzer hat sie gelöscht, oder ihre Zeit ist abgelaufen.',
    wrongKey: 'Diese Seite kann nicht geöffnet werden. Der Link ist nicht korrekt.',
    busy: 'Zu viele Anfragen. Warte eine Minute und lade die Seite dann neu.',
    failed: 'Diese Seite kann jetzt nicht geladen werden. Versuche es später noch einmal.',
    oldBrowser: 'Dieser Browser kann die Seite nicht öffnen. Verwende einen neueren Browser.',
  },
};

const texts = navigator.language.toLowerCase().startsWith('de') ? TEXTS.de : TEXTS.en;
const message = document.getElementById('message')!;
const frame = document.querySelector('iframe')!;

function show(text: string): void {
  message.textContent = text;
}

async function load(): Promise<string | null> {
  show(texts.loading);
  const key = location.hash.slice(1);
  if (!key) return texts.noKey;
  // For example Safari before 16.4. openSnapshot would report an incorrect link.
  if (typeof DecompressionStream === 'undefined') return texts.oldBrowser;
  let res: Response;
  try {
    res = await fetch(`${location.pathname.replace(/\/+$/, '')}/data`, { cache: 'no-store', credentials: 'omit' });
  } catch {
    return texts.failed;
  }
  if (res.status === 404 || res.status === 410) return texts.gone;
  if (res.status === 429) return texts.busy;
  if (!res.ok) return texts.failed;
  let html: string;
  try {
    html = await openSnapshot(new Uint8Array(await res.arrayBuffer()), key, decryptInScript);
  } catch (e) {
    return e instanceof SnapshotError ? texts.wrongKey : texts.failed;
  }
  // Only the head, because the full document can have many MiB.
  const end = html.indexOf('</title>');
  const title = end < 0 ? '' : new DOMParser().parseFromString(html.slice(0, end + 8), 'text/html').title;
  if (title) document.title = title;
  frame.src = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
  frame.hidden = false;
  message.hidden = true;
  return null;
}

void load()
  .catch(() => texts.failed)
  .then((problem) => {
    if (problem) show(problem);
  });

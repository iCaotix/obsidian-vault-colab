import type { SetupLinkInfo } from '@vault-colab/shared';
import { useEffect, useRef } from 'preact/hooks';
import { when } from './format.ts';
import { copy, Heading } from './ui.tsx';

// Setup links (design doc: Accounts, setup links): the one just made, with
// its QR code, and the welcome sheet to print for its person.

/** Where BRAT installs the plugin from, for the welcome sheet (README: Plugin releases). */
const PLUGIN_REPO = 'iCaotix/obsidian-vault-colab';

/** A setup link's QR code as SVG: its modules, a quiet zone of four, dark on white in any colour scheme. */
function Qr({ qr, px }: { qr: SetupLinkInfo['qr']; px: number }) {
  const side = qr.size + 8;
  return (
    <svg
      viewBox={`-4 -4 ${side} ${side}`}
      width={px}
      height={px}
      shape-rendering="crispEdges"
      role="img"
      aria-label="QR code of the setup link"
    >
      <rect x={-4} y={-4} width={side} height={side} fill="#fff" />
      <path d={qr.path} fill="#000" />
    </svg>
  );
}

const forVault = (link: SetupLinkInfo, words: string) => (link.vault ? `${words} ${link.vault}` : '');

/** A new setup link, shown once: its QR code, the link, and the welcome sheet to print. */
export function SetupResult({ link, onClose }: { link: SetupLinkInfo; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.scrollIntoView({ block: 'start' }), [link]);
  const print = () => {
    // Only the sheet prints, and only while this asks for it: printing the page itself prints the page.
    document.body.classList.add('printing');
    window.print();
  };
  return (
    <div class="setting-group" ref={ref}>
      <Heading title={`Setup link for ${link.username}${forVault(link, ', for the vault')}`}>
        <button type="button" onClick={onClose}>
          Done
        </button>
      </Heading>
      <div class="setting-items">
        <div class="setting-item mod-setup-link">
          <div class="qr">
            <Qr qr={link.qr} px={168} />
          </div>
          <div class="setting-item-info">
            <div class="setting-item-name">Scan it on a phone or tablet, or open it on a computer</div>
            <div class="setting-item-description">
              Obsidian opens and logs the device in, once the Vault Colab plugin is installed there. The link is shown
              only now, and logs in one device, once, until {when(link.expires_at)}.
            </div>
            <code>{link.link}</code>
          </div>
          <div class="setting-item-control mod-column">
            <button type="button" onClick={() => copy(link.link)}>
              Copy link
            </button>
            <button type="button" class="mod-cta" onClick={print}>
              Print welcome sheet
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/** The welcome sheet: printed alone, filled in for one setup link. A child of body, which the print style needs. */
export function WelcomeSheet({ link }: { link: SetupLinkInfo }) {
  return (
    <article id="sheet">
      <h1>Vault Colab for {link.author_name}</h1>
      <p>
        Your account on <strong>{link.service_url}</strong> is <strong>{link.username}</strong>. Your notes sync with
        the Git repo set up for you, and the people you share folders with see only those folders.
      </p>
      <ol>
        <li>
          Install Obsidian from obsidian.md, and open the vault to sync, or create an empty one
          {forVault(link, ', named')}.
        </li>
        <li>
          In Obsidian's settings, under <em>Community plugins</em>, install and enable <strong>BRAT</strong>. In BRAT,
          choose <em>Add beta plugin</em>, enter <code>{PLUGIN_REPO}</code>, and enable <strong>Vault Colab</strong>.
        </li>
        <li>
          On a phone or tablet, scan this code with the camera. On a computer, open the link below. Obsidian opens and
          logs the device in. If it does not, run <em>Vault Colab: Log in</em>, choose <em>I have a setup link</em>, and
          paste the link.
        </li>
      </ol>
      <div class="qr">
        <Qr qr={link.qr} px={220} />
      </div>
      <p>
        <code>{link.link}</code>
      </p>
      <p class="small">
        The link works once, on one device, until {when(link.expires_at)}. Each further device needs a link of its own:
        ask your admin. Keep this sheet to yourself until the link is used, since it logs in as you.
      </p>
    </article>
  );
}

/** Printing ends: the page prints as itself again. */
export function usePrintReset(): void {
  useEffect(() => {
    const reset = () => document.body.classList.remove('printing');
    window.addEventListener('afterprint', reset);
    return () => window.removeEventListener('afterprint', reset);
  }, []);
}

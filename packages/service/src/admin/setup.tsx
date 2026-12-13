import type { SetupLinkInfo } from '@vault-colab/shared';
import { useEffect, useRef } from 'preact/hooks';
import { when } from './format.ts';
import { copy, Heading } from './ui.tsx';

// Setup links (design doc: Accounts, setup links): the new link with its QR
// code, and the welcome sheet to print for its user.

/** The repo from which BRAT installs the plugin, for the welcome sheet (README: Releasing the plugin). */
const PLUGIN_REPO = 'iCaotix/obsidian-vault-colab';

/**
 * The QR code of a setup link as SVG: its modules, and an empty border of four
 * modules. It is dark on white in all color schemes.
 */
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

/** A new setup link, which shows only one time: its QR code, the link, and the welcome sheet to print. */
export function SetupResult({ link, onClose }: { link: SetupLinkInfo; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.scrollIntoView({ block: 'start' }), [link]);
  const print = () => {
    // Only the sheet prints, and only after a click on this button. The print command of the browser prints the page.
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
            <div class="setting-item-name">Scan the code on a phone or tablet, or open the link on a computer</div>
            <div class="setting-item-description">
              The Vault Colab plugin must be installed on the device. Obsidian then opens and logs the device in. This
              is the only time that the link shows. It logs in one device, one time, until {when(link.expires_at)}.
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

/**
 * The welcome sheet for one setup link. It prints without the page. The print
 * style must have it as a child of body.
 */
export function WelcomeSheet({ link }: { link: SetupLinkInfo }) {
  return (
    <article id="sheet">
      <h1>Vault Colab for {link.author_name}</h1>
      <p>
        Your account on <strong>{link.service_url}</strong> is <strong>{link.username}</strong>. Your notes sync with
        the Git repo that your admin selected for you. The people with whom you share folders see only those folders.
      </p>
      <ol>
        <li>
          Install Obsidian from obsidian.md. Open the vault that you want to sync, or create an empty vault
          {forVault(link, ', named')}.
        </li>
        <li>
          In the settings of Obsidian, under <em>Community plugins</em>, install and enable <strong>BRAT</strong>. In
          BRAT, click <em>Add beta plugin</em>, enter <code>{PLUGIN_REPO}</code>, and enable{' '}
          <strong>Vault Colab</strong>.
        </li>
        <li>
          On a phone or tablet, scan this code with the camera. On a computer, open the link below. Obsidian opens and
          logs the device in. If this does not occur, run <em>Vault Colab: Log in</em>, choose{' '}
          <em>I have a setup link</em>, and paste the link.
        </li>
      </ol>
      <div class="qr">
        <Qr qr={link.qr} px={220} />
      </div>
      <p>
        <code>{link.link}</code>
      </p>
      <p class="small">
        You can use the link one time, on one device, until {when(link.expires_at)}. Each additional device must have
        its own link. Ask your admin for it. Do not show this sheet to other persons until you use the link, because the
        link logs in as you.
      </p>
    </article>
  );
}

/** After the print: the page prints as usual again. */
export function usePrintReset(): void {
  useEffect(() => {
    const reset = () => document.body.classList.remove('printing');
    window.addEventListener('afterprint', reset);
    return () => window.removeEventListener('afterprint', reset);
  }, []);
}

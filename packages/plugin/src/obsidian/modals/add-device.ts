import type { SetupLinkInfo } from '@vault-colab/shared';
import { type App, Setting } from 'obsidian';
import { t } from '../../i18n/index.ts';
import { FormModal } from './form.ts';

/** Quiet zone around the code, in modules, as scanners want it. */
const QUIET = 4;

/**
 * Add a device (design doc: Accounts, setup links): a setup link of the
 * user's own as a QR code, to scan with the camera of a phone or tablet that
 * has Obsidian and the plugin. Opening it there logs that device in and takes
 * the vault it names. The code is shown only now.
 */
export class AddDeviceModal extends FormModal<true> {
  private readonly link: SetupLinkInfo;

  constructor(app: App, link: SetupLinkInfo) {
    super(app);
    this.link = link;
  }

  override onOpen(): void {
    const { link } = this;
    this.titleEl.setText(t('addDevice.title'));
    this.contentEl.createEl('p', { text: t('addDevice.intro', { user: link.username }) });
    this.contentEl.createEl('p', {
      text: link.vault ? t('addDevice.vault', { vault: link.vault }) : t('addDevice.noVault'),
    });

    // Dark on light whatever the theme, which is what cameras read.
    const side = link.qr.size + 2 * QUIET;
    const box = this.contentEl.createDiv({ attr: { style: 'text-align: center' } });
    const svg = box.createSvg('svg', {
      attr: {
        viewBox: `-${QUIET} -${QUIET} ${side} ${side}`,
        width: 260,
        height: 260,
        'shape-rendering': 'crispEdges',
        role: 'img',
        'aria-label': t('addDevice.title'),
      },
    });
    svg.createSvg('rect', { attr: { x: -QUIET, y: -QUIET, width: side, height: side, fill: '#fff' } });
    svg.createSvg('path', { attr: { d: link.qr.path, fill: '#000' } });

    this.contentEl.createEl('p', {
      text: t('addDevice.validUntil', { time: new Date(link.expires_at).toLocaleTimeString() }),
    });
    this.contentEl.createEl('p', { text: t('addDevice.private'), cls: 'mod-warning' });
    new Setting(this.contentEl)
      .setDesc(t('addDevice.noCamera'))
      .addButton((b) => b.setButtonText(t('button.copyLink')).onClick(() => navigator.clipboard.writeText(link.link)))
      .addButton((b) =>
        b
          .setButtonText(t('button.done'))
          .setCta()
          .onClick(() => this.finish(true)),
      );
  }
}

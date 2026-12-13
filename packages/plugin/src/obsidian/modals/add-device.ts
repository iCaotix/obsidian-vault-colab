import type { SetupLinkInfo } from '@vault-colab/shared';
import { type App, Setting } from 'obsidian';
import { t } from '../../i18n/index.ts';
import { FormModal } from './form.ts';

/** The empty border around the code, in modules, which scanners must have. */
const QUIET = 4;

/**
 * Add a device (design doc: Accounts, setup links). The dialog shows a setup
 * link of the user as a QR code. The user scans it with the camera of a phone
 * or tablet that has Obsidian and the plugin. The link then logs that device in
 * and gives it the vault. This is the only time that the dialog shows the code.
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

    // The code is always dark on a light background, in all themes, because cameras read it in this form.
    const side = link.qr.size + 2 * QUIET;
    const box = this.contentEl.createDiv({ cls: 'vault-colab-qr' });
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

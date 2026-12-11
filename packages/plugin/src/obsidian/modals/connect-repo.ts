import { Setting } from 'obsidian';
import { t } from '../../i18n/index.ts';
import { FormModal } from './form.ts';

export interface RepoInput {
  url: string;
  branch: string;
  authKind: 'ssh' | 'https' | 'none';
  username: string;
  token: string;
}

export class ConnectRepoModal extends FormModal<RepoInput> {
  override onOpen(): void {
    this.titleEl.setText(t('connect.title'));
    const v: RepoInput = { url: '', branch: 'main', authKind: 'ssh', username: '', token: '' };
    new Setting(this.contentEl)
      .setName(t('connect.cloneUrl'))
      .setDesc(t('connect.cloneUrlDesc'))
      .addText((field) => field.onChange((x) => (v.url = x.trim())));
    new Setting(this.contentEl)
      .setName(t('connect.branch'))
      .addText((field) => field.setValue(v.branch).onChange((x) => (v.branch = x.trim())));
    const https = this.contentEl.createDiv();
    https.hide();
    new Setting(this.contentEl).setName(t('shareDialog.access')).addDropdown((d) =>
      d
        .addOption('ssh', t('connect.ssh'))
        .addOption('https', t('connect.https'))
        .addOption('none', t('connect.none'))
        .setValue('ssh')
        .onChange((x) => {
          v.authKind = x as RepoInput['authKind'];
          if (v.authKind === 'https') https.show();
          else https.hide();
        }),
    );
    this.contentEl.appendChild(https);
    new Setting(https).setName(t('login.username')).addText((field) => field.onChange((x) => (v.username = x.trim())));
    new Setting(https)
      .setName(t('connect.token'))
      .setDesc(t('connect.tokenDesc'))
      .addText((field) => {
        field.inputEl.type = 'password';
        field.onChange((x) => (v.token = x.trim()));
      });
    new Setting(this.contentEl).addButton((b) =>
      b
        .setButtonText(t('button.connect'))
        .setCta()
        .onClick(() => this.finish(v)),
    );
  }
}

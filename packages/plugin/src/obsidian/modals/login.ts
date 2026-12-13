import { parseSetupLink } from '@vault-colab/shared';
import { type App, Setting } from 'obsidian';
import { plainHttpWarning } from '../../api.ts';
import { t } from '../../i18n/index.ts';
import { FormModal, stacked } from './form.ts';

export interface LoginInput {
  serviceUrl: string;
  /** Has a value for a login with a setup link from the admin: the link or its code. */
  setup: string;
  username: string;
  password: string;
  /** Has a value when the user makes a new account with an invite. */
  invite: string;
  /** The name for commits. It is only for an invite. */
  authorName: string;
}

export class LoginModal extends FormModal<LoginInput> {
  private readonly values: LoginInput;

  constructor(app: App, serviceUrl: string, username: string) {
    super(app);
    this.values = { serviceUrl, username, setup: '', password: '', invite: '', authorName: '' };
  }

  override onOpen(): void {
    this.titleEl.setText(t('login.title'));
    const url = new Setting(this.contentEl).setName(t('login.serviceUrl'));
    const warn = () => url.setErrorMessage(plainHttpWarning(this.values.serviceUrl));
    let urlField: { setValue(value: string): unknown } | null = null;
    url.addText((field) => {
      urlField = field;
      field
        .setPlaceholder('https://colab.example.org')
        .setValue(this.values.serviceUrl)
        .onChange((v) => {
          this.values.serviceUrl = v.trim();
          warn();
        });
    });
    warn();

    // The rows that the dialog shows and hides are directly in the dialog, and
    // not in a box. Obsidian removes the padding from the first row and the
    // last row of a box.
    let withSetup = false;
    let withInvite = false;
    let submit: { setButtonText(text: string): unknown } | null = null;
    const show = () => {
      setup.settingEl.toggle(withSetup);
      for (const row of credentials) row.settingEl.toggle(!withSetup);
      for (const row of newAccount) row.settingEl.toggle(!withSetup && withInvite);
      submit?.setButtonText(t(!withSetup && withInvite ? 'login.createAccount' : 'command.logIn'));
    };

    // A setup link from the admin replaces the username and the password.
    new Setting(this.contentEl)
      .setName(t('login.haveSetupLink'))
      .setDesc(t('login.haveSetupLinkDesc'))
      .addToggle((field) =>
        field.onChange((on) => {
          withSetup = on;
          if (!on) this.values.setup = '';
          show();
        }),
      );
    const setup = stacked(new Setting(this.contentEl))
      .setName(t('login.setupLink'))
      .addText((field) =>
        field.setPlaceholder('obsidian://vault-colab-setup?…').onChange((v) => {
          this.values.setup = v.trim();
          // The link contains the address of its service. The URL above changes to this address.
          const service = parseSetupLink(v)?.service;
          if (service) {
            this.values.serviceUrl = service;
            urlField?.setValue(service);
            warn();
          }
        }),
      );

    const credentials = [
      new Setting(this.contentEl).setName(t('login.username')).addText((field) =>
        field.setValue(this.values.username).onChange((v) => {
          this.values.username = v.trim();
        }),
      ),
      new Setting(this.contentEl).setName(t('login.password')).addText((field) => {
        field.inputEl.type = 'password';
        field.onChange((v) => {
          this.values.password = v;
        });
      }),
      new Setting(this.contentEl)
        .setName(t('login.haveInvite'))
        .setDesc(t('login.haveInviteDesc'))
        .addToggle((field) =>
          field.onChange((on) => {
            withInvite = on;
            if (!on) this.values.invite = '';
            show();
          }),
        ),
    ];
    const newAccount = [
      new Setting(this.contentEl).setName(t('login.inviteCode')).addText((field) =>
        field.onChange((v) => {
          this.values.invite = v.trim();
        }),
      ),
      new Setting(this.contentEl)
        .setName(t('login.yourName'))
        .setDesc(t('login.yourNameDesc'))
        .addText((field) =>
          field.onChange((v) => {
            this.values.authorName = v.trim();
          }),
        ),
    ];
    show();

    new Setting(this.contentEl).addButton((b) => {
      submit = b;
      b.setButtonText(t('command.logIn'))
        .setCta()
        .onClick(() => this.finish(this.values));
    });
  }
}

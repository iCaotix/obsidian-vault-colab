import { parseSetupLink } from '@vault-colab/shared';
import { type App, Setting } from 'obsidian';
import { plainHttpWarning } from '../../api.ts';
import { t } from '../../i18n/index.ts';
import { FormModal } from './form.ts';

export interface LoginInput {
  serviceUrl: string;
  /** Set when logging in with a setup link from the admin: the link, or its code. */
  setup: string;
  username: string;
  password: string;
  /** Set when creating a new account with an invite. */
  invite: string;
  /** Name for commits; only used with an invite. */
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
    const newAccount = this.contentEl.createDiv();
    newAccount.hide();
    const url = new Setting(this.contentEl).setName(t('login.serviceUrl'));
    const warn = () => {
      url.descEl.empty();
      const warning = plainHttpWarning(this.values.serviceUrl);
      if (warning) url.descEl.createSpan({ cls: 'mod-warning', text: warning });
    };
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

    // A setup link from the admin stands in for username and password.
    const setup = this.contentEl.createDiv();
    const credentials = this.contentEl.createDiv();
    new Setting(setup).setName(t('login.setupLink')).addText((field) =>
      field.setPlaceholder('obsidian://vault-colab-setup?…').onChange((v) => {
        this.values.setup = v.trim();
        // The link names its service: the URL above follows it.
        const service = parseSetupLink(v)?.service;
        if (service) {
          this.values.serviceUrl = service;
          urlField?.setValue(service);
          warn();
        }
      }),
    );
    setup.hide();
    this.contentEl.insertBefore(
      new Setting(this.contentEl)
        .setName(t('login.haveSetupLink'))
        .setDesc(t('login.haveSetupLinkDesc'))
        .addToggle((field) =>
          field.onChange((on) => {
            if (on) {
              setup.show();
              credentials.hide();
            } else {
              setup.hide();
              credentials.show();
              this.values.setup = '';
            }
          }),
        ).settingEl,
      setup,
    );

    new Setting(credentials).setName(t('login.username')).addText((field) =>
      field.setValue(this.values.username).onChange((v) => {
        this.values.username = v.trim();
      }),
    );
    new Setting(credentials).setName(t('login.password')).addText((field) => {
      field.inputEl.type = 'password';
      field.onChange((v) => {
        this.values.password = v;
      });
    });

    let submit: { setButtonText(text: string): unknown } | null = null;
    new Setting(credentials)
      .setName(t('login.haveInvite'))
      .setDesc(t('login.haveInviteDesc'))
      .addToggle((field) =>
        field.onChange((on) => {
          if (on) newAccount.show();
          else {
            newAccount.hide();
            this.values.invite = '';
          }
          submit?.setButtonText(t(on ? 'login.createAccount' : 'command.logIn'));
        }),
      );
    credentials.appendChild(newAccount);
    new Setting(newAccount).setName(t('login.inviteCode')).addText((field) =>
      field.onChange((v) => {
        this.values.invite = v.trim();
      }),
    );
    new Setting(newAccount)
      .setName(t('login.yourName'))
      .setDesc(t('login.yourNameDesc'))
      .addText((field) =>
        field.onChange((v) => {
          this.values.authorName = v.trim();
        }),
      );

    new Setting(this.contentEl).addButton((b) => {
      submit = b;
      b.setButtonText(t('command.logIn'))
        .setCta()
        .onClick(() => this.finish(this.values));
    });
  }
}

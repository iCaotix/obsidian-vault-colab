import type {
  AutosaveMode,
  OfferedShareInfo,
  OwnedShareInfo,
  PeerUsersResponse,
  RepoInfo,
  SessionInfo,
  ShareMode,
  UnsavedFile,
  VaultInfo,
} from '@vault-colab/shared';
import { parseSetupLink } from '@vault-colab/shared';
import { type App, Modal, Notice, Setting } from 'obsidian';
import { plainHttpWarning } from '../api.ts';
import { stateText, t, tn } from '../i18n/index.ts';
import { changedByText, type Preview } from '../review.ts';

/** A small form: one Setting per field, a submit button, and a promise for the values. */
abstract class FormModal<T> extends Modal {
  private resolve: (value: T | null) => void = () => {};
  private done = false;

  ask(): Promise<T | null> {
    return new Promise((resolve) => {
      this.resolve = resolve;
      this.open();
    });
  }

  protected finish(value: T | null): void {
    this.done = true;
    this.resolve(value);
    this.close();
  }

  override onClose(): void {
    if (!this.done) this.resolve(null);
    this.contentEl.empty();
  }
}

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

/** Shows a new invite code once; the service keeps only its hash. */
export class InviteModal extends FormModal<true> {
  private readonly token: string;
  private readonly expires: string;

  constructor(app: App, token: string, expires: string) {
    super(app);
    this.token = token;
    this.expires = expires;
  }

  override onOpen(): void {
    this.titleEl.setText(t('invite.title'));
    this.contentEl.createEl('p', {
      text: t('invite.validUntil', { time: new Date(this.expires).toLocaleString() }),
    });
    const pre = this.contentEl.createEl('pre');
    pre.setText(this.token);
    pre.style.userSelect = 'text';
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText(t('button.copy')).onClick(() => navigator.clipboard.writeText(this.token)))
      .addButton((b) =>
        b
          .setButtonText(t('button.done'))
          .setCta()
          .onClick(() => this.finish(true)),
      );
  }
}

/** Which of the user's service vaults this Obsidian vault is (design doc: Vaults). */
export class VaultPickerModal extends FormModal<{ id: number } | { create: string }> {
  private readonly vaults: VaultInfo[];
  private readonly suggestedName: string;

  constructor(app: App, vaults: VaultInfo[], suggestedName: string) {
    super(app);
    this.vaults = vaults;
    this.suggestedName = suggestedName;
  }

  override onOpen(): void {
    this.titleEl.setText(t('picker.title'));
    for (const v of this.vaults) {
      new Setting(this.contentEl)
        .setName(v.name)
        .setDesc(tn('picker.mounts', v.mounts.length))
        .addButton((b) => b.setButtonText(t('button.use')).onClick(() => this.finish({ id: v.id })));
    }
    let name = this.suggestedName;
    new Setting(this.contentEl)
      .setName(t('picker.newVault'))
      .addText((field) => field.setValue(name).onChange((v) => (name = v.trim())))
      .addButton((b) =>
        b
          .setButtonText(t('button.create'))
          .setCta()
          .onClick(() => this.finish({ create: name })),
      );
  }
}

export class ShareModal extends FormModal<{ recipient: string; mode: ShareMode }> {
  private readonly folder: string;
  private readonly suggestions: PeerUsersResponse['users'];

  /** `suggestions`: users of peer services, offered as the recipient is typed. */
  constructor(app: App, folder: string, suggestions: PeerUsersResponse['users'] = []) {
    super(app);
    this.folder = folder;
    this.suggestions = suggestions;
  }

  override onOpen(): void {
    this.titleEl.setText(t('shareDialog.title', { folder: this.folder }));
    let recipient = '';
    let mode: ShareMode = 'rw';
    new Setting(this.contentEl)
      .setName(t('shareDialog.recipient'))
      .setDesc(this.suggestions.length > 0 ? t('shareDialog.recipientFederated') : t('shareDialog.recipientLocal'))
      .addText((field) => {
        field.onChange((v) => {
          recipient = v.trim();
        });
        if (this.suggestions.length > 0) {
          const id = 'vault-colab-share-recipients';
          const list = this.contentEl.createEl('datalist', { attr: { id } });
          for (const u of this.suggestions)
            list.createEl('option', { attr: { value: u.address, label: u.author_name } });
          field.inputEl.setAttr('list', id);
        }
      });
    new Setting(this.contentEl).setName(t('shareDialog.access')).addDropdown((d) =>
      d
        .addOption('rw', t('access.canEdit'))
        .addOption('ro', t('access.readOnly'))
        .setValue(mode)
        .onChange((v) => {
          mode = v as ShareMode;
        }),
    );
    new Setting(this.contentEl).addButton((b) =>
      b
        .setButtonText(t('shareDialog.share'))
        .setCta()
        .onClick(() => this.finish({ recipient, mode })),
    );
  }
}

/** A share offered to this user; `remote` for one from a user of a peer service, whose id is the offer's. */
export type OfferedItem = Pick<OfferedShareInfo, 'id' | 'shared_by' | 'folder_name' | 'mode' | 'state'> & {
  remote?: boolean;
};

export class AcceptSharesModal extends FormModal<{ shareId: number; name: string; remote: boolean }> {
  private readonly offered: OfferedItem[];

  constructor(app: App, offered: OfferedItem[]) {
    super(app);
    this.offered = offered;
  }

  override onOpen(): void {
    this.titleEl.setText(t('accept.title'));
    if (this.offered.length === 0) {
      this.contentEl.setText(t('accept.nothing'));
      return;
    }
    for (const s of this.offered) {
      let name = s.folder_name;
      new Setting(this.contentEl)
        .setName(t('accept.from', { folder: s.folder_name, owner: s.shared_by }))
        .setDesc(t(s.mode === 'ro' ? 'accept.folderNameReadOnly' : 'accept.folderName'))
        .addText((field) => field.setValue(name).onChange((v) => (name = v.trim())))
        .addButton((b) =>
          b
            .setButtonText(t('accept.add'))
            .setCta()
            .onClick(() => this.finish({ shareId: s.id, name, remote: s.remote === true })),
        );
    }
  }
}

export type ShareAction =
  | { kind: 'stop'; shareId: number }
  | { kind: 'mode'; shareId: number; mode: ShareMode }
  | { kind: 'leave'; shareId: number; remote?: boolean };

/** Folders this user shares, and folders shared with them. */
export class ManageSharesModal extends FormModal<ShareAction> {
  private readonly owned: OwnedShareInfo[];
  private readonly offered: OfferedItem[];

  constructor(app: App, owned: OwnedShareInfo[], offered: OfferedItem[]) {
    super(app);
    this.owned = owned;
    this.offered = offered;
  }

  override onOpen(): void {
    this.titleEl.setText(t('shares.title'));
    this.contentEl.createEl('h4', { text: t('shares.byYou') });
    if (this.owned.length === 0) this.contentEl.createEl('p', { text: t('shares.none') });
    for (const s of this.owned) {
      const other: ShareMode = s.mode === 'rw' ? 'ro' : 'rw';
      new Setting(this.contentEl)
        .setName(t('shares.with', { path: s.path, recipient: s.recipient }))
        .setDesc(
          t('shares.modeState', {
            mode: t(s.mode === 'rw' ? 'access.canEdit' : 'access.readOnly'),
            state: stateText(s.state),
          }),
        )
        .addButton((b) =>
          b
            .setButtonText(t(other === 'ro' ? 'shares.makeReadOnly' : 'shares.allowEditing'))
            .onClick(() => this.finish({ kind: 'mode', shareId: s.id, mode: other })),
        )
        .addButton((b) =>
          b
            .setButtonText(t('shares.stop'))
            .setWarning()
            .onClick(() => this.finish({ kind: 'stop', shareId: s.id })),
        );
    }
    this.contentEl.createEl('h4', { text: t('shares.withYou') });
    if (this.offered.length === 0) this.contentEl.createEl('p', { text: t('shares.none') });
    for (const s of this.offered) {
      new Setting(this.contentEl)
        .setName(t('accept.from', { folder: s.folder_name, owner: s.shared_by }))
        .setDesc(
          t('shares.modeState', {
            mode: t(s.mode === 'rw' ? 'access.canEdit' : 'access.readOnly'),
            state: stateText(s.state),
          }),
        )
        .addButton((b) =>
          b
            .setButtonText(t('shares.leave'))
            .setWarning()
            .onClick(() => this.finish({ kind: 'leave', shareId: s.id, remote: s.remote === true })),
        );
    }
  }
}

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

/** Shows the deploy key and waits until the owner has added it. */
export class DeployKeyModal extends FormModal<true> {
  private readonly publicKey: string;

  constructor(app: App, publicKey: string) {
    super(app);
    this.publicKey = publicKey;
  }

  override onOpen(): void {
    this.titleEl.setText(t('deployKey.title'));
    this.contentEl.createEl('p', {
      text: t('deployKey.text'),
    });
    const pre = this.contentEl.createEl('pre');
    pre.setText(this.publicKey);
    pre.style.whiteSpace = 'pre-wrap';
    pre.style.wordBreak = 'break-all';
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText(t('button.copy')).onClick(() => navigator.clipboard.writeText(this.publicKey)))
      .addButton((b) =>
        b
          .setButtonText(t('deployKey.added'))
          .setCta()
          .onClick(() => this.finish(true)),
      );
  }
}

export class ConfirmModal extends FormModal<true> {
  private readonly text: string;
  private readonly action: string;

  constructor(app: App, text: string, action: string) {
    super(app);
    this.text = text;
    this.action = action;
  }

  override onOpen(): void {
    this.contentEl.createEl('p', { text: this.text });
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText(t('button.notNow')).onClick(() => this.finish(null)))
      .addButton((b) =>
        b
          .setButtonText(this.action)
          .setCta()
          .onClick(() => this.finish(true)),
      );
  }
}

/** The user's logged-in devices; picks one to end. */
export class SessionsModal extends FormModal<SessionInfo> {
  private readonly sessions: SessionInfo[];

  constructor(app: App, sessions: SessionInfo[]) {
    super(app);
    this.sessions = sessions;
  }

  override onOpen(): void {
    this.titleEl.setText(t('sessionsDialog.title'));
    for (const s of this.sessions) {
      const used = new Date(s.last_used_at).toLocaleString();
      new Setting(this.contentEl)
        .setName(s.current ? t('sessionsDialog.thisDevice', { device: s.device_name }) : s.device_name)
        .setDesc(t('sessionsDialog.used', { used, created: new Date(s.created_at).toLocaleDateString() }))
        .addButton((b) =>
          b
            .setButtonText(t(s.current ? 'command.logOut' : 'button.end'))
            .setWarning()
            .onClick(() => this.finish(s)),
        );
    }
  }
}

export type RepoAction =
  /** An HTTPS repo moved to another host carries its new username and token; the service refuses the move otherwise. */
  | { kind: 'move'; url: string; branch: string; username?: string; token?: string }
  | { kind: 'rotate-key' }
  | { kind: 'token'; username: string; token: string }
  | { kind: 'size-step'; gib: number }
  | { kind: 'autosave'; mode: AutosaveMode; hours: number }
  | { kind: 'ignore'; text: string }
  | { kind: 'add-owner'; username: string }
  | { kind: 'remove-owner'; username: string }
  | { kind: 'disconnect' };

/** One repo's settings: where it lives, its credential, its owners (design doc: Co-owners). */
export class ManageRepoModal extends FormModal<RepoAction> {
  private readonly repo: RepoInfo;
  private readonly me: string;

  constructor(app: App, repo: RepoInfo, me: string) {
    super(app);
    this.repo = repo;
    this.me = me;
  }

  override onOpen(): void {
    const r = this.repo;
    this.titleEl.setText(t('repoDialog.title'));
    const size =
      r.size_bytes === null
        ? t('repoDialog.notMeasured')
        : r.size_bytes >= 1024 ** 3
          ? `${(r.size_bytes / 1024 ** 3).toFixed(2)} GiB`
          : `${(r.size_bytes / 1024 ** 2).toFixed(1)} MiB`;
    this.contentEl.createEl('p', {
      text: t('repoDialog.summary', { url: r.url, branch: r.branch, state: stateText(r.state), size }),
    });
    if (r.state_detail) this.contentEl.createEl('p', { text: r.state_detail, cls: 'mod-warning' });

    let url = r.url;
    let branch = r.branch;
    // HTTPS only: the Token fields below, which a move to another host needs too.
    let username = '';
    let token = '';
    new Setting(this.contentEl)
      .setName(t('repoDialog.location'))
      .setDesc(r.auth_kind === 'https' ? t('repoDialog.locationHttps') : t('repoDialog.locationDesc'))
      .addText((field) => field.setValue(url).onChange((v) => (url = v.trim())))
      .addText((field) => field.setValue(branch).onChange((v) => (branch = v.trim())))
      .addButton((b) =>
        b.setButtonText(t('repoDialog.move')).onClick(() => {
          if (!url || !branch || (url === r.url && branch === r.branch)) return;
          const credential = r.auth_kind === 'https' && username && token ? { username, token } : {};
          this.finish({ kind: 'move', url, branch, ...credential });
        }),
      );

    if (r.auth_kind === 'ssh') {
      new Setting(this.contentEl)
        .setName(t('repoDialog.deployKey'))
        .setDesc(t('repoDialog.deployKeyDesc'))
        .addButton((b) =>
          b.setButtonText(t('button.copy')).onClick(() => navigator.clipboard.writeText(r.public_key ?? '')),
        )
        .addButton((b) => b.setButtonText(t('repoDialog.newKey')).onClick(() => this.finish({ kind: 'rotate-key' })));
    } else if (r.auth_kind === 'https') {
      new Setting(this.contentEl)
        .setName(t('repoDialog.token'))
        .setDesc(t('repoDialog.tokenDesc'))
        .addText((field) =>
          field.setPlaceholder(t('repoDialog.usernamePlaceholder')).onChange((v) => (username = v.trim())),
        )
        .addText((field) => {
          field.inputEl.type = 'password';
          field.setPlaceholder(t('repoDialog.tokenPlaceholder')).onChange((v) => (token = v.trim()));
        })
        .addButton((b) =>
          b.setButtonText(t('repoDialog.replace')).onClick(() => {
            if (username && token) this.finish({ kind: 'token', username, token });
          }),
        );
    }

    // TODO: Settings, "When unsaved changes are saved by themselves". Older services lack it.
    if (r.autosave) {
      let mode: AutosaveMode = r.autosave;
      let hours = (r.autosave_idle_minutes ?? 120) / 60;
      const auto = new Setting(this.contentEl).setName(t('repoDialog.autosave')).setDesc(t('repoDialog.autosaveDesc'));
      let hoursField: { inputEl: HTMLInputElement } | null = null;
      auto
        .addDropdown((d) =>
          d
            .addOptions({
              night: t('repoDialog.everyNight'),
              idle: t('repoDialog.afterQuiet'),
              off: t('repoDialog.never'),
            })
            .setValue(mode)
            .onChange((v) => {
              mode = v as AutosaveMode;
              hoursField?.inputEl.toggle(mode === 'idle');
            }),
        )
        .addText((field) => {
          hoursField = field;
          field.inputEl.type = 'number';
          field.inputEl.step = '0.5';
          field.inputEl.min = '0.5';
          field.inputEl.title = t('repoDialog.hours');
          field.inputEl.toggle(mode === 'idle');
          field.setValue(String(hours)).onChange((v) => (hours = Number(v)));
        })
        .addButton((b) =>
          b.setButtonText(t('command.save')).onClick(() => {
            if (mode !== 'idle' || hours > 0) this.finish({ kind: 'autosave', mode, hours });
          }),
        );
    }

    // TODO: Settings, "An ignore list for the whole repo". Older services lack it.
    if (r.ignore !== undefined) {
      let text = r.ignore;
      new Setting(this.contentEl)
        .setName(t('repoDialog.ignore'))
        .setDesc(t('repoDialog.ignoreDesc'))
        .addTextArea((field) => {
          field.setPlaceholder('.trash/\n*.tmp');
          field.inputEl.rows = 4;
          field.setValue(text).onChange((v) => (text = v));
        })
        .addButton((b) => b.setButtonText(t('command.save')).onClick(() => this.finish({ kind: 'ignore', text })));
    }

    let gib = r.size_alert_step / 1024 ** 3;
    new Setting(this.contentEl)
      .setName(t('repoDialog.sizeAlert'))
      .setDesc(t('repoDialog.sizeAlertDesc'))
      .addText((field) => {
        field.inputEl.type = 'number';
        field.setValue(String(gib)).onChange((v) => (gib = Number(v)));
      })
      .addButton((b) =>
        b.setButtonText(t('command.save')).onClick(() => {
          if (gib > 0) this.finish({ kind: 'size-step', gib });
        }),
      );

    this.contentEl.createEl('h4', { text: t('repoDialog.owners') });
    for (const owner of r.owners) {
      const s = new Setting(this.contentEl).setName(owner === this.me ? t('repoDialog.you', { owner }) : owner);
      if (r.owners.length > 1) {
        s.addButton((b) =>
          b
            .setButtonText(t('button.remove'))
            .setWarning()
            .onClick(() => this.finish({ kind: 'remove-owner', username: owner })),
        );
      }
    }
    let newOwner = '';
    new Setting(this.contentEl)
      .setName(t('repoDialog.addOwner'))
      .setDesc(t('repoDialog.addOwnerDesc'))
      .addText((field) =>
        field.setPlaceholder(t('repoDialog.usernamePlaceholder')).onChange((v) => (newOwner = v.trim())),
      )
      .addButton((b) =>
        b.setButtonText(t('button.add')).onClick(() => {
          if (newOwner) this.finish({ kind: 'add-owner', username: newOwner });
        }),
      );

    new Setting(this.contentEl)
      .setName(t('repoDialog.disconnect'))
      .setDesc(t('repoDialog.disconnectDesc'))
      .addButton((b) =>
        b
          .setButtonText(t('button.disconnect'))
          .setWarning()
          .onClick(() => this.finish({ kind: 'disconnect' })),
      );
  }
}

/** One mount's unsaved files, for the list of what the next Save commits. */
export interface UnsavedGroup {
  mountId: number;
  /** "This vault", or the shared folder's name. */
  label: string;
  /** Where the mount's files are in this vault: '' or `<name>/`. */
  folder: string;
  readOnly: boolean;
  files: UnsavedFile[];
  /** Why the list could not be read, instead of files. */
  error?: string;
}

/** What to do with the ticked files: their mount paths, per mount. */
export interface UnsavedAction {
  kind: 'save' | 'revert';
  paths: Map<number, string[]>;
  /** For a save: the commit message, or '' for the one the service makes up. */
  message: string;
}

/** A field for a save's commit message, given in the box below the files. */
function messageField(el: HTMLElement, onChange: (message: string) => void): void {
  new Setting(el)
    .setName(t('message.name'))
    .setDesc(t('message.desc'))
    .addTextArea((field) => {
      field.setPlaceholder(t('message.placeholder'));
      field.inputEl.rows = 3;
      field.onChange(onChange);
    });
}

/** Asks for a save's commit message, when the setting says to (TODO: Settings, "A message for Save"). */
export class SaveMessageModal extends FormModal<{ message: string }> {
  override onOpen(): void {
    this.titleEl.setText(t('command.save'));
    let message = '';
    messageField(this.contentEl, (v) => {
      message = v;
    });
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText(t('button.notNow')).onClick(() => this.finish(null)))
      .addButton((b) =>
        b
          .setButtonText(t('command.save'))
          .setCta()
          .onClick(() => this.finish({ message })),
      );
  }
}

const sizeText = (n: number) =>
  n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`;

/**
 * What the next Save commits (TODO: Features): every unsaved file of the
 * vault, who changed it, and its diff on a click. Ticked files can be saved
 * on their own, or reverted to the branch's version.
 */
export class UnsavedModal extends FormModal<UnsavedAction> {
  private readonly groups: UnsavedGroup[];
  private readonly show: (group: UnsavedGroup, file: UnsavedFile) => Promise<Preview>;
  private readonly ticked = new Map<number, Set<string>>();
  /** Every checkbox, for Tick all. */
  private readonly boxes: { box: HTMLInputElement; set: Set<string>; path: string }[] = [];
  private readonly urls: string[] = [];
  private message = '';

  constructor(app: App, groups: UnsavedGroup[], show: (group: UnsavedGroup, file: UnsavedFile) => Promise<Preview>) {
    super(app);
    this.groups = groups;
    this.show = show;
  }

  override onOpen(): void {
    this.titleEl.setText(t('unsaved.title'));
    const files = this.groups.reduce((n, g) => n + g.files.length, 0);
    if (files === 0 && this.groups.every((g) => !g.error)) {
      this.contentEl.createEl('p', { text: t('unsaved.nothing') });
      return;
    }
    this.contentEl.createEl('p', { text: t('unsaved.intro') });
    const tickAll = new Setting(this.contentEl);
    for (const group of this.groups) this.renderGroup(group);
    if (this.boxes.length > 1) {
      tickAll.addButton((b) => {
        b.setButtonText(t('unsaved.tickAll')).onClick(() => {
          const all = this.boxes.every((x) => x.box.checked);
          for (const x of this.boxes) {
            x.box.checked = !all;
            if (x.box.checked) x.set.add(x.path);
            else x.set.delete(x.path);
          }
          b.setButtonText(t(all ? 'unsaved.tickAll' : 'unsaved.untickAll'));
        });
      });
    } else tickAll.settingEl.remove();
    if (this.groups.some((g) => !g.readOnly && g.files.length > 0)) {
      messageField(this.contentEl, (v) => {
        this.message = v;
      });
    }
    new Setting(this.contentEl)
      .addButton((b) =>
        b
          .setButtonText(t('unsaved.revertTicked'))
          .setWarning()
          .onClick(() => this.act('revert')),
      )
      .addButton((b) =>
        b
          .setButtonText(t('unsaved.saveTicked'))
          .setCta()
          .onClick(() => this.act('save')),
      );
  }

  override onClose(): void {
    for (const url of this.urls) URL.revokeObjectURL(url);
    super.onClose();
  }

  private act(kind: UnsavedAction['kind']): void {
    const paths = new Map<number, string[]>();
    for (const [id, set] of this.ticked) if (set.size > 0) paths.set(id, [...set]);
    if (paths.size === 0) {
      new Notice(t('unsaved.tickFirst'));
      return;
    }
    this.finish({ kind, paths, message: this.message });
  }

  private renderGroup(group: UnsavedGroup): void {
    const heading = group.readOnly ? t('unsaved.readOnlyHeading', { label: group.label }) : group.label;
    this.contentEl.createEl('h4', { text: heading });
    if (group.error) {
      this.contentEl.createEl('p', { text: group.error, cls: 'mod-warning' });
      return;
    }
    if (group.files.length === 0) {
      this.contentEl.createEl('p', { text: t('unsaved.none') });
      return;
    }
    const ticked = new Set<string>();
    this.ticked.set(group.mountId, ticked);
    for (const file of group.files) {
      const row = this.contentEl.createDiv();
      const line = row.createDiv();
      line.style.display = 'flex';
      line.style.gap = '0.5em';
      line.style.alignItems = 'baseline';
      if (!group.readOnly) {
        const box = line.createEl('input', { type: 'checkbox' });
        this.boxes.push({ box, set: ticked, path: file.path });
        box.addEventListener('change', () => {
          if (box.checked) ticked.add(file.path);
          else ticked.delete(file.path);
        });
      }
      line.createSpan({ text: t(`change.${file.change}`), cls: 'setting-item-description' });
      const shown = file.old_path ? `${group.folder}${file.old_path} → ${file.path}` : group.folder + file.path;
      const name = line.createEl('a', { text: shown, href: '#' });
      const by = changedByText(file);
      const last = file.changed_by
        .map((c) => c.changed_at)
        .sort()
        .at(-1);
      const when = last ? new Date(last).toLocaleString() : '';
      line.createSpan({
        text: [by && t('unsaved.by', { names: by }), when].filter(Boolean).join(', '),
        cls: 'setting-item-description',
      });
      const details = row.createDiv();
      details.hide();
      let loaded = false;
      name.addEventListener('click', (e) => {
        e.preventDefault();
        if (details.isShown()) {
          details.hide();
          return;
        }
        details.show();
        if (loaded) return;
        loaded = true;
        details.setText(t('unsaved.loading'));
        this.show(group, file).then(
          (p) => this.renderPreview(details, p),
          (err: unknown) =>
            details.setText(t('unsaved.loadFailed', { error: err instanceof Error ? err.message : String(err) })),
        );
      });
    }
  }

  private renderPreview(el: HTMLElement, p: Preview): void {
    el.empty();
    if (p.kind === 'text') {
      const pre = el.createEl('pre');
      pre.style.whiteSpace = 'pre-wrap';
      pre.style.userSelect = 'text';
      for (const l of p.lines) {
        if ('skipped' in l) {
          const s = pre.createDiv({ text: tn('unsaved.unchangedLines', l.skipped) });
          s.style.color = 'var(--text-faint)';
          continue;
        }
        const d = pre.createDiv({ text: `${l.kind} ${l.text}` });
        if (l.kind === '+') d.style.color = 'var(--text-success)';
        if (l.kind === '-') d.style.color = 'var(--text-error)';
      }
      if (p.lines.length === 0) el.createEl('p', { text: t('unsaved.noLinesChanged') });
      return;
    }
    if (p.kind === 'image') {
      const both = el.createDiv();
      both.style.display = 'flex';
      both.style.gap = '1em';
      for (const [label, bytes, missing] of [
        [t('unsaved.onBranch'), p.before, t('unsaved.newFile')],
        [t('unsaved.unsaved'), p.after, t('change.deleted')],
      ] as const) {
        const side = both.createDiv();
        side.style.flex = '1';
        side.createDiv({ text: label, cls: 'setting-item-description' });
        if (!bytes) {
          side.createDiv({ text: missing });
          continue;
        }
        const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: p.type }));
        this.urls.push(url);
        const img = side.createEl('img', { attr: { src: url } });
        img.style.maxWidth = '100%';
      }
      return;
    }
    const before = p.before === null ? t('unsaved.newFile') : sizeText(p.before);
    const after = p.after === null ? t('change.deleted') : sizeText(p.after);
    el.createEl('p', { text: t('unsaved.sizes', { before, after }) });
  }
}

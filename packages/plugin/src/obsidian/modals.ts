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
import { type App, Modal, Notice, Setting } from 'obsidian';
import { plainHttpWarning } from '../api.ts';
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
    this.values = { serviceUrl, username, password: '', invite: '', authorName: '' };
  }

  override onOpen(): void {
    this.titleEl.setText('Log in to Vault Colab');
    const newAccount = this.contentEl.createDiv();
    newAccount.hide();
    const url = new Setting(this.contentEl).setName('Service URL');
    const warn = () => {
      url.descEl.empty();
      const warning = plainHttpWarning(this.values.serviceUrl);
      if (warning) url.descEl.createSpan({ cls: 'mod-warning', text: warning });
    };
    url.addText((t) =>
      t
        .setPlaceholder('https://colab.example.org')
        .setValue(this.values.serviceUrl)
        .onChange((v) => {
          this.values.serviceUrl = v.trim();
          warn();
        }),
    );
    warn();
    new Setting(this.contentEl).setName('Username').addText((t) =>
      t.setValue(this.values.username).onChange((v) => {
        this.values.username = v.trim();
      }),
    );
    new Setting(this.contentEl).setName('Password').addText((t) => {
      t.inputEl.type = 'password';
      t.onChange((v) => {
        this.values.password = v;
      });
    });

    let submit: { setButtonText(text: string): unknown } | null = null;
    new Setting(this.contentEl)
      .setName('I have an invite')
      .setDesc('Create a new account with an invite code from the admin.')
      .addToggle((t) =>
        t.onChange((on) => {
          if (on) newAccount.show();
          else {
            newAccount.hide();
            this.values.invite = '';
          }
          submit?.setButtonText(on ? 'Create account' : 'Log in');
        }),
      );
    this.contentEl.appendChild(newAccount);
    new Setting(newAccount).setName('Invite code').addText((t) =>
      t.onChange((v) => {
        this.values.invite = v.trim();
      }),
    );
    new Setting(newAccount)
      .setName('Your name')
      .setDesc('Shown as the author of your changes in the history of repos you edit.')
      .addText((t) =>
        t.onChange((v) => {
          this.values.authorName = v.trim();
        }),
      );

    new Setting(this.contentEl).addButton((b) => {
      submit = b;
      b.setButtonText('Log in')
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
    this.titleEl.setText('New invite');
    this.contentEl.createEl('p', {
      text: `Single use, valid until ${new Date(this.expires).toLocaleString()}. It is shown only now.`,
    });
    const pre = this.contentEl.createEl('pre');
    pre.setText(this.token);
    pre.style.userSelect = 'text';
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText('Copy').onClick(() => navigator.clipboard.writeText(this.token)))
      .addButton((b) =>
        b
          .setButtonText('Done')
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
    this.titleEl.setText('Which vault is this?');
    for (const v of this.vaults) {
      new Setting(this.contentEl)
        .setName(v.name)
        .setDesc(`${v.mounts.length} mount(s)`)
        .addButton((b) => b.setButtonText('Use').onClick(() => this.finish({ id: v.id })));
    }
    let name = this.suggestedName;
    new Setting(this.contentEl)
      .setName('New vault')
      .addText((t) => t.setValue(name).onChange((v) => (name = v.trim())))
      .addButton((b) =>
        b
          .setButtonText('Create')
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
    this.titleEl.setText(`Share ${this.folder}`);
    let recipient = '';
    let mode: ShareMode = 'rw';
    new Setting(this.contentEl)
      .setName('Recipient')
      .setDesc(
        this.suggestions.length > 0
          ? 'Their Vault Colab username, or name@service for someone on another service'
          : 'Their Vault Colab username',
      )
      .addText((t) => {
        t.onChange((v) => {
          recipient = v.trim();
        });
        if (this.suggestions.length > 0) {
          const id = 'vault-colab-share-recipients';
          const list = this.contentEl.createEl('datalist', { attr: { id } });
          for (const u of this.suggestions)
            list.createEl('option', { attr: { value: u.address, label: u.author_name } });
          t.inputEl.setAttr('list', id);
        }
      });
    new Setting(this.contentEl).setName('Access').addDropdown((d) =>
      d
        .addOption('rw', 'Can edit')
        .addOption('ro', 'Read only')
        .setValue(mode)
        .onChange((v) => {
          mode = v as ShareMode;
        }),
    );
    new Setting(this.contentEl).addButton((b) =>
      b
        .setButtonText('Share')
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
    this.titleEl.setText('Shared with you');
    if (this.offered.length === 0) {
      this.contentEl.setText('No folder is shared with you that this vault does not have yet.');
      return;
    }
    for (const s of this.offered) {
      let name = s.folder_name;
      new Setting(this.contentEl)
        .setName(`${s.folder_name} from ${s.shared_by}`)
        .setDesc(s.mode === 'ro' ? 'Read only. Folder name in this vault:' : 'Folder name in this vault:')
        .addText((t) => t.setValue(name).onChange((v) => (name = v.trim())))
        .addButton((b) =>
          b
            .setButtonText('Add to this vault')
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
    this.titleEl.setText('Shares');
    this.contentEl.createEl('h4', { text: 'Shared by you' });
    if (this.owned.length === 0) this.contentEl.createEl('p', { text: 'None.' });
    for (const s of this.owned) {
      const other: ShareMode = s.mode === 'rw' ? 'ro' : 'rw';
      new Setting(this.contentEl)
        .setName(`${s.path} with ${s.recipient}`)
        .setDesc(`${s.mode === 'rw' ? 'Can edit' : 'Read only'}, ${s.state}`)
        .addButton((b) =>
          b
            .setButtonText(other === 'ro' ? 'Make read only' : 'Allow editing')
            .onClick(() => this.finish({ kind: 'mode', shareId: s.id, mode: other })),
        )
        .addButton((b) =>
          b
            .setButtonText('Stop sharing')
            .setWarning()
            .onClick(() => this.finish({ kind: 'stop', shareId: s.id })),
        );
    }
    this.contentEl.createEl('h4', { text: 'Shared with you' });
    if (this.offered.length === 0) this.contentEl.createEl('p', { text: 'None.' });
    for (const s of this.offered) {
      new Setting(this.contentEl)
        .setName(`${s.folder_name} from ${s.shared_by}`)
        .setDesc(`${s.mode === 'rw' ? 'Can edit' : 'Read only'}, ${s.state}`)
        .addButton((b) =>
          b
            .setButtonText('Leave')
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
    this.titleEl.setText("Connect this vault's repo");
    const v: RepoInput = { url: '', branch: 'main', authKind: 'ssh', username: '', token: '' };
    new Setting(this.contentEl)
      .setName('Clone URL')
      .setDesc(
        'ssh://git@host:port/owner/repo.git, git@host:owner/repo.git or https://…; for a local test, a path on the service host',
      )
      .addText((t) => t.onChange((x) => (v.url = x.trim())));
    new Setting(this.contentEl)
      .setName('Branch')
      .addText((t) => t.setValue(v.branch).onChange((x) => (v.branch = x.trim())));
    const https = this.contentEl.createDiv();
    https.hide();
    new Setting(this.contentEl).setName('Access').addDropdown((d) =>
      d
        .addOption('ssh', 'SSH deploy key (recommended)')
        .addOption('https', 'HTTPS token')
        .addOption('none', 'Local path, no credential (test setups only)')
        .setValue('ssh')
        .onChange((x) => {
          v.authKind = x as RepoInput['authKind'];
          if (v.authKind === 'https') https.show();
          else https.hide();
        }),
    );
    this.contentEl.appendChild(https);
    new Setting(https).setName('Username').addText((t) => t.onChange((x) => (v.username = x.trim())));
    new Setting(https)
      .setName('Token')
      .setDesc('Limit it to this one repo: the service can do whatever the token allows.')
      .addText((t) => {
        t.inputEl.type = 'password';
        t.onChange((x) => (v.token = x.trim()));
      });
    new Setting(this.contentEl).addButton((b) =>
      b
        .setButtonText('Connect')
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
    this.titleEl.setText('Add this deploy key');
    this.contentEl.createEl('p', {
      text: 'Add the key on your Git host as a deploy key with write access, then verify.',
    });
    const pre = this.contentEl.createEl('pre');
    pre.setText(this.publicKey);
    pre.style.whiteSpace = 'pre-wrap';
    pre.style.wordBreak = 'break-all';
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText('Copy').onClick(() => navigator.clipboard.writeText(this.publicKey)))
      .addButton((b) =>
        b
          .setButtonText('I added it, verify')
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
      .addButton((b) => b.setButtonText('Not now').onClick(() => this.finish(null)))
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
    this.titleEl.setText('Logged-in devices');
    for (const s of this.sessions) {
      const used = new Date(s.last_used_at).toLocaleString();
      new Setting(this.contentEl)
        .setName(s.current ? `${s.device_name} (this device)` : s.device_name)
        .setDesc(`Last used ${used}, logged in ${new Date(s.created_at).toLocaleDateString()}`)
        .addButton((b) =>
          b
            .setButtonText(s.current ? 'Log out' : 'End')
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
    this.titleEl.setText('Manage the repo');
    const size =
      r.size_bytes === null
        ? 'not measured yet'
        : r.size_bytes >= 1024 ** 3
          ? `${(r.size_bytes / 1024 ** 3).toFixed(2)} GiB`
          : `${(r.size_bytes / 1024 ** 2).toFixed(1)} MiB`;
    this.contentEl.createEl('p', { text: `${r.url}, branch ${r.branch}: ${r.state}. Size ${size}.` });
    if (r.state_detail) this.contentEl.createEl('p', { text: r.state_detail, cls: 'mod-warning' });

    let url = r.url;
    let branch = r.branch;
    // HTTPS only: the Token fields below, which a move to another host needs too.
    let username = '';
    let token = '';
    new Setting(this.contentEl)
      .setName('Location')
      .setDesc(
        r.auth_kind === 'https'
          ? 'After a move, the service clones the repo again from here. Verify it afterwards. Another host needs a username and token for it, in the Token fields below.'
          : 'After a move, the service clones the repo again from here. Verify it afterwards.',
      )
      .addText((t) => t.setValue(url).onChange((v) => (url = v.trim())))
      .addText((t) => t.setValue(branch).onChange((v) => (branch = v.trim())))
      .addButton((b) =>
        b.setButtonText('Move').onClick(() => {
          if (!url || !branch || (url === r.url && branch === r.branch)) return;
          const credential = r.auth_kind === 'https' && username && token ? { username, token } : {};
          this.finish({ kind: 'move', url, branch, ...credential });
        }),
      );

    if (r.auth_kind === 'ssh') {
      new Setting(this.contentEl)
        .setName('Deploy key')
        .setDesc('A new key replaces the old one. Syncs pause until it is added on the host and verified.')
        .addButton((b) => b.setButtonText('Copy').onClick(() => navigator.clipboard.writeText(r.public_key ?? '')))
        .addButton((b) => b.setButtonText('New key').onClick(() => this.finish({ kind: 'rotate-key' })));
    } else if (r.auth_kind === 'https') {
      new Setting(this.contentEl)
        .setName('Token')
        .setDesc('A new username and token, limited to this repo.')
        .addText((t) => t.setPlaceholder('username').onChange((v) => (username = v.trim())))
        .addText((t) => {
          t.inputEl.type = 'password';
          t.setPlaceholder('token').onChange((v) => (token = v.trim()));
        })
        .addButton((b) =>
          b.setButtonText('Replace').onClick(() => {
            if (username && token) this.finish({ kind: 'token', username, token });
          }),
        );
    }

    // TODO: Settings, "When unsaved changes are saved by themselves". Older services lack it.
    if (r.autosave) {
      let mode: AutosaveMode = r.autosave;
      let hours = (r.autosave_idle_minutes ?? 120) / 60;
      const auto = new Setting(this.contentEl)
        .setName('Saved by themselves')
        .setDesc(
          'When changes nobody saved are committed by the service: every night, once nobody changed anything for some hours, or never.',
        );
      let hoursField: { inputEl: HTMLInputElement } | null = null;
      auto
        .addDropdown((d) =>
          d
            .addOptions({ night: 'Every night', idle: 'After a quiet time', off: 'Never' })
            .setValue(mode)
            .onChange((v) => {
              mode = v as AutosaveMode;
              hoursField?.inputEl.toggle(mode === 'idle');
            }),
        )
        .addText((t) => {
          hoursField = t;
          t.inputEl.type = 'number';
          t.inputEl.step = '0.5';
          t.inputEl.min = '0.5';
          t.inputEl.title = 'Hours without changes';
          t.inputEl.toggle(mode === 'idle');
          t.setValue(String(hours)).onChange((v) => (hours = Number(v)));
        })
        .addButton((b) =>
          b.setButtonText('Save').onClick(() => {
            if (mode !== 'idle' || hours > 0) this.finish({ kind: 'autosave', mode, hours });
          }),
        );
    }

    // TODO: Settings, "An ignore list for the whole repo". Older services lack it.
    if (r.ignore !== undefined) {
      let text = r.ignore;
      new Setting(this.contentEl)
        .setName('Ignored in the whole repo')
        .setDesc(
          'Paths no device of anyone syncs, and the service never takes into the repo: one per line, as in the ignore list of a device. Files already in Git stay there.',
        )
        .addTextArea((t) => {
          t.setPlaceholder('.trash/\n*.tmp');
          t.inputEl.rows = 4;
          t.setValue(text).onChange((v) => (text = v));
        })
        .addButton((b) => b.setButtonText('Save').onClick(() => this.finish({ kind: 'ignore', text })));
    }

    let gib = r.size_alert_step / 1024 ** 3;
    new Setting(this.contentEl)
      .setName('Size alert')
      .setDesc('Every owner is warned each time the repo grows past another step of this many GiB.')
      .addText((t) => {
        t.inputEl.type = 'number';
        t.setValue(String(gib)).onChange((v) => (gib = Number(v)));
      })
      .addButton((b) =>
        b.setButtonText('Save').onClick(() => {
          if (gib > 0) this.finish({ kind: 'size-step', gib });
        }),
      );

    this.contentEl.createEl('h4', { text: 'Owners' });
    for (const owner of r.owners) {
      const s = new Setting(this.contentEl).setName(owner === this.me ? `${owner} (you)` : owner);
      if (r.owners.length > 1) {
        s.addButton((b) =>
          b
            .setButtonText('Remove')
            .setWarning()
            .onClick(() => this.finish({ kind: 'remove-owner', username: owner })),
        );
      }
    }
    let newOwner = '';
    new Setting(this.contentEl)
      .setName('Add an owner')
      .setDesc(
        "Owners can use the repo as a vault root, share its folders and manage it, all of it, including this vault's plugins.",
      )
      .addText((t) => t.setPlaceholder('username').onChange((v) => (newOwner = v.trim())))
      .addButton((b) =>
        b.setButtonText('Add').onClick(() => {
          if (newOwner) this.finish({ kind: 'add-owner', username: newOwner });
        }),
      );

    new Setting(this.contentEl)
      .setName('Disconnect')
      .setDesc(
        'The service forgets the repo and its credential, for every owner. The repo and its history stay on the host.',
      )
      .addButton((b) =>
        b
          .setButtonText('Disconnect')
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
    .setName('Message')
    .setDesc('The commit message. Left empty, it says who saved how many files.')
    .addTextArea((t) => {
      t.setPlaceholder('What changed, and why');
      t.inputEl.rows = 3;
      t.onChange(onChange);
    });
}

/** Asks for a save's commit message, when the setting says to (TODO: Settings, "A message for Save"). */
export class SaveMessageModal extends FormModal<{ message: string }> {
  override onOpen(): void {
    this.titleEl.setText('Save');
    let message = '';
    messageField(this.contentEl, (v) => {
      message = v;
    });
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText('Not now').onClick(() => this.finish(null)))
      .addButton((b) =>
        b
          .setButtonText('Save')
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
  private readonly urls: string[] = [];
  private message = '';

  constructor(app: App, groups: UnsavedGroup[], show: (group: UnsavedGroup, file: UnsavedFile) => Promise<Preview>) {
    super(app);
    this.groups = groups;
    this.show = show;
  }

  override onOpen(): void {
    this.titleEl.setText('Unsaved changes');
    const files = this.groups.reduce((n, g) => n + g.files.length, 0);
    if (files === 0 && this.groups.every((g) => !g.error)) {
      this.contentEl.createEl('p', { text: 'Nothing is unsaved: everything is in Git.' });
      return;
    }
    this.contentEl.createEl('p', {
      text:
        'Synced to everyone, but not in Git yet. Click a file to see what changed. ' +
        'Tick files to save or revert only those; Save on its own saves them all.',
    });
    for (const group of this.groups) this.renderGroup(group);
    if (this.groups.some((g) => !g.readOnly && g.files.length > 0)) {
      messageField(this.contentEl, (v) => {
        this.message = v;
      });
    }
    new Setting(this.contentEl)
      .addButton((b) =>
        b
          .setButtonText('Revert ticked…')
          .setWarning()
          .onClick(() => this.act('revert')),
      )
      .addButton((b) =>
        b
          .setButtonText('Save ticked')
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
      new Notice('Tick the files first.');
      return;
    }
    this.finish({ kind, paths, message: this.message });
  }

  private renderGroup(group: UnsavedGroup): void {
    const heading = group.readOnly ? `${group.label} (read-only)` : group.label;
    this.contentEl.createEl('h4', { text: heading });
    if (group.error) {
      this.contentEl.createEl('p', { text: group.error, cls: 'mod-warning' });
      return;
    }
    if (group.files.length === 0) {
      this.contentEl.createEl('p', { text: 'Nothing unsaved.' });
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
        box.addEventListener('change', () => {
          if (box.checked) ticked.add(file.path);
          else ticked.delete(file.path);
        });
      }
      line.createSpan({ text: file.change, cls: 'setting-item-description' });
      const shown = file.old_path ? `${group.folder}${file.old_path} → ${file.path}` : group.folder + file.path;
      const name = line.createEl('a', { text: shown, href: '#' });
      const by = changedByText(file);
      const last = file.changed_by
        .map((c) => c.changed_at)
        .sort()
        .at(-1);
      const when = last ? new Date(last).toLocaleString() : '';
      line.createSpan({ text: [by && `by ${by}`, when].filter(Boolean).join(', '), cls: 'setting-item-description' });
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
        details.setText('Loading…');
        this.show(group, file).then(
          (p) => this.renderPreview(details, p),
          (err: unknown) => details.setText(`Could not load it: ${err instanceof Error ? err.message : String(err)}`),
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
          const s = pre.createDiv({ text: `⋯ ${l.skipped} unchanged ${l.skipped === 1 ? 'line' : 'lines'}` });
          s.style.color = 'var(--text-faint)';
          continue;
        }
        const d = pre.createDiv({ text: `${l.kind} ${l.text}` });
        if (l.kind === '+') d.style.color = 'var(--text-success)';
        if (l.kind === '-') d.style.color = 'var(--text-error)';
      }
      if (p.lines.length === 0) el.createEl('p', { text: 'No lines changed.' });
      return;
    }
    if (p.kind === 'image') {
      const both = el.createDiv();
      both.style.display = 'flex';
      both.style.gap = '1em';
      for (const [label, bytes] of [
        ['On the branch', p.before],
        ['Unsaved', p.after],
      ] as const) {
        const side = both.createDiv();
        side.style.flex = '1';
        side.createDiv({ text: label, cls: 'setting-item-description' });
        if (!bytes) {
          side.createDiv({ text: label === 'Unsaved' ? 'deleted' : 'new file' });
          continue;
        }
        const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: p.type }));
        this.urls.push(url);
        const img = side.createEl('img', { attr: { src: url } });
        img.style.maxWidth = '100%';
      }
      return;
    }
    const before = p.before === null ? 'new file' : sizeText(p.before);
    const after = p.after === null ? 'deleted' : sizeText(p.after);
    el.createEl('p', { text: `On the branch: ${before}. Unsaved: ${after}.` });
  }
}

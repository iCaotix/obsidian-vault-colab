import type {
  CommitRequest,
  CommitResponse,
  LiveResponse,
  MountInfo,
  PeerService,
  RevertRequest,
  RevertResponse,
  SaveRequest,
  SaveResponse,
  TreeResponse,
  UnsavedResponse,
  VaultInfo,
} from '@vault-colab/shared';
import { ApiClient, ApiError, type Transport } from './api.ts';
import type { PieceOptions, SyncApi } from './sync/types.ts';

// Federation on the device (design doc: Federation between services, The
// plugin). The user logs in at her own service only. A folder shared with
// her by a user of a peer service is a mount of kind `remote` in her vault:
// its files are at that service, in the mount `remote_mount_id` there, and
// the device reaches it with a session it gets there through an assertion
// from home. Everything on the device keys on the mount's id at home, the
// sync state included; only the requests go to the other service, with its
// own mount id.

/** A session at a peer service, kept in data.json, which never syncs. */
export interface RemoteSession {
  url: string;
  token: string | null;
  /** The vault there that holds this user's mounts, for its heads. */
  vaultId: number | null;
  /** `jenny@jennys-server`, the name others see at her cursor there. */
  username: string | null;
}

export interface ServicesOptions {
  /** The client of the user's own service. */
  home: ApiClient;
  transport: Transport;
  deviceName: () => string;
  /** Sessions by service name; changed in place, then saved. */
  sessions: () => Record<string, RemoteSession>;
  save: () => Promise<void>;
  /** A session at a service was made anew: its events and live sockets should use it. */
  renewed?: (service: string) => void;
}

/** A gone mount, as the service would answer for a share that ended. */
const gone = () => new ApiError(410, { error: 'mount_gone', message: 'the share has ended' });

export class Services implements SyncApi {
  private readonly opts: ServicesOptions;
  /** Remote mounts of the current vault, by their id at home. */
  private remote = new Map<number, MountInfo>();
  private readonly clients = new Map<string, ApiClient>();
  private readonly renewing = new Map<string, Promise<string>>();

  constructor(opts: ServicesOptions) {
    this.opts = opts;
  }

  /** The vault whose mounts are routed; after every /me. */
  setVault(vault: VaultInfo | null): void {
    this.remote = new Map((vault?.mounts ?? []).filter((m) => m.kind === 'remote').map((m) => [m.id, m]));
  }

  /** A mount's remote side, or undefined for a mount at home. */
  remoteOf(mountId: number): MountInfo | undefined {
    return this.remote.get(mountId);
  }

  /** The peer services the vault's remote mounts are at, each once. */
  services(): PeerService[] {
    const byName = new Map<string, PeerService>();
    for (const m of this.remote.values()) if (m.service && m.state !== 'revoked') byName.set(m.service.name, m.service);
    return [...byName.values()];
  }

  /** The home id of a mount, from its service's name and its id there. */
  homeId(service: string, remoteMountId: number): number | undefined {
    for (const m of this.remote.values()) {
      if (m.service?.name === service && m.remote_mount_id === remoteMountId) return m.id;
    }
    return undefined;
  }

  session(service: string): RemoteSession | undefined {
    return this.opts.sessions()[service];
  }

  /** The client of a peer service, which gets itself a session there when it has none. */
  client(service: PeerService): ApiClient {
    const sessions = this.opts.sessions();
    let client = this.clients.get(service.name);
    if (!client) {
      const kept = sessions[service.name];
      client = new ApiClient(service.url, kept?.url === service.url ? kept.token : null, this.opts.transport);
      client.renew = () => this.renew(service);
      this.clients.set(service.name, client);
    }
    if (client.baseUrl !== service.url.replace(/\/+$/, '')) {
      client.baseUrl = service.url.replace(/\/+$/, '');
      client.token = null;
    }
    return client;
  }

  /** A session at a peer service, made now unless the device has one. */
  async ensureSession(service: PeerService): Promise<RemoteSession> {
    const client = this.client(service);
    const kept = this.session(service.name);
    if (!client.token || !kept?.token) client.token = await this.renew(service);
    return this.session(service.name)!;
  }

  /** One renewal per service at a time: concurrent requests share it. */
  private renew(service: PeerService): Promise<string> {
    let pending = this.renewing.get(service.name);
    if (!pending) {
      pending = this.newSession(service).finally(() => this.renewing.delete(service.name));
      this.renewing.set(service.name, pending);
    }
    return pending;
  }

  private async newSession(service: PeerService): Promise<string> {
    const { assertion } = await this.opts.home.assertion(service.id);
    const there = new ApiClient(service.url, null, this.opts.transport);
    const s = await there.federationSession(assertion, this.opts.deviceName());
    this.opts.sessions()[service.name] = {
      url: service.url,
      token: s.token,
      vaultId: s.vault_id,
      username: s.username,
    };
    await this.opts.save();
    this.opts.renewed?.(service.name);
    return s.token;
  }

  /** Where a mount's requests go: the client and the mount's id there. */
  private route(mountId: number): { client: ApiClient; id: number } {
    const m = this.remote.get(mountId);
    if (!m) return { client: this.opts.home, id: mountId };
    // Stopped, left, or the peering ended: the folder leaves this device as a gone share's does.
    if (m.state === 'revoked' || !m.service || m.remote_mount_id === undefined) throw gone();
    return { client: this.client(m.service), id: m.remote_mount_id };
  }

  // --- SyncApi, and the rest of a mount's requests ---------------------------------

  tree(mountId: number): Promise<TreeResponse> {
    const { client, id } = this.route(mountId);
    return client.tree(id);
  }

  blob(mountId: number, sha: string): Promise<Uint8Array> {
    const { client, id } = this.route(mountId);
    return client.blob(id, sha);
  }

  blobPart(mountId: number, sha: string, offset: number, length: number): Promise<Uint8Array> {
    const { client, id } = this.route(mountId);
    return client.blobPart(id, sha, offset, length);
  }

  upload(mountId: number, sha: string, content: Uint8Array, options: PieceOptions): Promise<void> {
    const { client, id } = this.route(mountId);
    return client.upload(id, sha, content, options);
  }

  changes(mountId: number, request: CommitRequest): Promise<CommitResponse> {
    const { client, id } = this.route(mountId);
    return client.changes(id, request);
  }

  save(mountId: number, request?: SaveRequest): Promise<SaveResponse> {
    const { client, id } = this.route(mountId);
    return client.save(id, request);
  }

  unsaved(mountId: number): Promise<UnsavedResponse> {
    const { client, id } = this.route(mountId);
    return client.unsaved(id);
  }

  revert(mountId: number, request: RevertRequest): Promise<RevertResponse> {
    const { client, id } = this.route(mountId);
    return client.revert(id, request);
  }

  live(mountId: number, path: string): Promise<LiveResponse> {
    const { client, id } = this.route(mountId);
    return client.live(id, path);
  }

  /**
   * Every mount's working copy and unsaved count, by id at home: the home
   * service's, and each peer service's for the remote mounts there. A service
   * that cannot be reached is left out, as a mount that cannot be resolved is.
   */
  async heads(vaultId: number): Promise<{ id: number; head: string | null; unsaved: number }[]> {
    const all = [...(await this.opts.home.heads(vaultId)).mounts];
    for (const service of this.services()) {
      try {
        const session = await this.ensureSession(service);
        if (session.vaultId === null) continue;
        for (const m of (await this.client(service).heads(session.vaultId)).mounts) {
          const id = this.homeId(service.name, m.id);
          if (id !== undefined) all.push({ ...m, id });
        }
      } catch {
        // out of reach now; its mounts sync when it is back
      }
    }
    return all;
  }

  /** Logging out at home: every session at a peer service ends too. */
  async logout(): Promise<void> {
    const sessions = this.opts.sessions();
    await Promise.allSettled(
      Object.values(sessions).map(async (s) => {
        if (s.token) await new ApiClient(s.url, s.token, this.opts.transport).logout();
      }),
    );
    this.forget();
  }

  /** Forget every session at a peer service, as after the home session ended. */
  forget(): void {
    const sessions = this.opts.sessions();
    for (const name of Object.keys(sessions)) delete sessions[name];
    this.clients.clear();
  }
}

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
} from '@vault-collab/shared';
import { ApiClient, ApiError, type Transport } from './api.ts';
import type { PieceOptions, SyncApi } from './sync/types.ts';

// Federation on the device (docs/design/federation.md). The files of a mount of
// the type `remote` are at a peer service, in the mount `remote_mount_id`. The
// device gets a session there with an assertion from the home service.
//
// All the data on the device uses the id of the mount at the home service, also
// the sync state. Only the requests go to the other service, with its own mount
// id.

/** In data.json, which never syncs. */
export interface RemoteSession {
  url: string;
  token: string | null;
  /** The vault at that service that contains the mounts of this user, for its heads. */
  vaultId: number | null;
  /** `jenny@jennys-server`, the name that other users see at the cursor of this user there. */
  username: string | null;
}

export interface ServicesOptions {
  home: ApiClient;
  transport: Transport;
  deviceName: () => string;
  /** By the name of the service. The code changes this object and then saves it. */
  sessions: () => Record<string, RemoteSession>;
  save: () => Promise<void>;
  /** The event socket and the live socket of the service must use the new session. */
  renewed?: (service: string) => void;
}

/** The same as the answer of the service for an ended share. */
const gone = () => new ApiError(410, { error: 'mount_gone', message: 'the share is ended' });

export class Services implements SyncApi {
  private readonly opts: ServicesOptions;
  /** By their id at the home service. */
  private remote = new Map<number, MountInfo>();
  private readonly clients = new Map<string, ApiClient>();
  private readonly renewing = new Map<string, Promise<string>>();

  constructor(opts: ServicesOptions) {
    this.opts = opts;
  }

  setVault(vault: VaultInfo | null): void {
    this.remote = new Map((vault?.mounts ?? []).filter((m) => m.kind === 'remote').map((m) => [m.id, m]));
  }

  /** Undefined for a mount at the home service. */
  remoteOf(mountId: number): MountInfo | undefined {
    return this.remote.get(mountId);
  }

  services(): PeerService[] {
    const byName = new Map<string, PeerService>();
    for (const m of this.remote.values()) if (m.service && m.state !== 'revoked') byName.set(m.service.name, m.service);
    return [...byName.values()];
  }

  homeId(service: string, remoteMountId: number): number | undefined {
    for (const m of this.remote.values()) {
      if (m.service?.name === service && m.remote_mount_id === remoteMountId) return m.id;
    }
    return undefined;
  }

  session(service: string): RemoteSession | undefined {
    return this.opts.sessions()[service];
  }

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

  async ensureSession(service: PeerService): Promise<RemoteSession> {
    const client = this.client(service);
    const kept = this.session(service.name);
    if (!client.token || !kept?.token) client.token = await this.renew(service);
    return this.session(service.name)!;
  }

  /** Concurrent requests share one renewal. */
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

  private route(mountId: number): { client: ApiClient; id: number } {
    const m = this.remote.get(mountId);
    if (!m) return { client: this.opts.home, id: mountId };
    // The share or the peering ended. The folder goes away from this device.
    if (m.state === 'revoked' || !m.service || m.remote_mount_id === undefined) throw gone();
    return { client: this.client(m.service), id: m.remote_mount_id };
  }

  // --- SyncApi, and the other requests of a mount ---------------------------------

  tree(mountId: number): Promise<TreeResponse> {
    const { client, id } = this.route(mountId);
    return client.tree(id);
  }

  blob(mountId: number, sha: string): Promise<Uint8Array> {
    const { client, id } = this.route(mountId);
    return client.blob(id, sha);
  }

  blobs(mountId: number, shas: readonly string[]): Promise<Map<string, Uint8Array>> {
    const { client, id } = this.route(mountId);
    return client.blobs(id, shas);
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
   * All the mounts, by their id at the home service. If there is no connection to
   * a service, its mounts are not in the result.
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
        // the mounts of this service sync when the connection is back
      }
    }
    return all;
  }

  async logout(): Promise<void> {
    const sessions = this.opts.sessions();
    await Promise.allSettled(
      Object.values(sessions).map(async (s) => {
        if (s.token) await new ApiClient(s.url, s.token, this.opts.transport).logout();
      }),
    );
    this.forget();
  }

  forget(): void {
    const sessions = this.opts.sessions();
    for (const name of Object.keys(sessions)) delete sessions[name];
    this.clients.clear();
  }
}

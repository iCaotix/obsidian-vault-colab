import {
  type AutosaveMode,
  CLIENT_VERSION_HEADER,
  type CommitRequest,
  type CommitResponse,
  type ErrorResponse,
  type FederationAbout,
  type FederationSession,
  type HeadsResponse,
  type InviteResponse,
  type LiveRequest,
  type LiveResponse,
  type LoginRequest,
  type LoginResponse,
  type MeResponse,
  type MountInfo,
  type OwnedShareInfo,
  type OwnSetupLinkRequest,
  type PeerAssertion,
  type PeerUsersResponse,
  type PieceResponse,
  type RegisterRequest,
  type RepoInfo,
  type RevertRequest,
  type RevertResponse,
  type SaveRequest,
  type SaveResponse,
  type SessionInfo,
  type SetupLinkInfo,
  type SetupRequest,
  type SetupResponse,
  type ShareMode,
  type TreeResponse,
  type UnsavedResponse,
  type UploadResponse,
  type UserInfo,
  type UsersResponse,
  type VaultInfo,
} from '@vault-colab/shared';
import { t } from './i18n/index.ts';
import type { PieceOptions, SyncApi } from './sync/types.ts';

export interface HttpRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  /** JSON as text, or a file's raw bytes for an upload. */
  body?: string | Uint8Array<ArrayBuffer>;
}

export interface HttpResponse {
  status: number;
  bytes: Uint8Array;
}

/** Obsidian's requestUrl in the plugin, the service app itself in tests. */
export type Transport = (request: HttpRequest) => Promise<HttpResponse>;

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly paths: string[];
  /** On `upload_offset`: where the next piece starts. */
  readonly received: number | null;

  constructor(status: number, body: ErrorResponse | null) {
    super(body?.message ?? body?.error ?? `HTTP ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.code = body?.error ?? `http_${status}`;
    this.paths = body?.paths ?? [];
    this.received = body?.received ?? null;
  }
}

const decoder = new TextDecoder();

/** How often one request waits out a 429 before it gives up. */
const RATE_LIMIT_RETRIES = 5;

/** How often a piece of an upload or download is sent again when the network fails, before the sync does. */
const PIECE_RETRIES = 2;
/** How often an upload is told to go on elsewhere, without a piece taken in between, before it gives up. */
const MAX_OFFSET_ANSWERS = 5;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class ApiClient implements SyncApi {
  /**
   * The plugin's version, sent with every request, so the admin page shows
   * which device runs which (design doc: Status). Set once at load.
   */
  static version: string | null = null;
  baseUrl: string;
  token: string | null;
  /**
   * Federation: a new session when there is none or the service ended it, for
   * a peer service where the user never logs in. Answers its token; the
   * request is sent once more with it.
   */
  renew: (() => Promise<string>) | null = null;
  private readonly transport: Transport;
  private readonly wait: (ms: number) => Promise<void>;

  constructor(baseUrl: string, token: string | null, transport: Transport, wait = sleep) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = token;
    this.transport = transport;
    this.wait = wait;
  }

  /** A request; a Uint8Array body goes raw, anything else as JSON. */
  private async request(method: string, path: string, body?: unknown): Promise<HttpResponse> {
    if (!this.token && this.renew) this.token = await this.renew();
    const headers: Record<string, string> = {};
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    if (ApiClient.version) headers[CLIENT_VERSION_HEADER] = ApiClient.version;
    const req: HttpRequest = { method, url: `${this.baseUrl}${path}`, headers };
    if (body instanceof Uint8Array) {
      headers['content-type'] = 'application/octet-stream';
      req.body = body as Uint8Array<ArrayBuffer>;
    } else if (body !== undefined) {
      headers['content-type'] = 'application/json';
      req.body = JSON.stringify(body);
    }
    let renewed = false;
    for (let attempt = 0; ; attempt++) {
      const res = await this.transport(req);
      if (res.status < 400) return res;
      if (res.status === 401 && this.renew && !renewed) {
        renewed = true;
        this.token = await this.renew();
        headers.authorization = `Bearer ${this.token}`;
        continue;
      }
      let parsed: ErrorResponse | null = null;
      try {
        parsed = JSON.parse(decoder.decode(res.bytes)) as ErrorResponse;
      } catch {
        // not a JSON error body
      }
      // Rate limited (design doc: Trust boundaries): a big first sync slows
      // down instead of failing.
      if (res.status === 429 && attempt < RATE_LIMIT_RETRIES) {
        await this.wait(Math.min(parsed?.retry_after ?? 1, 60) * 1000);
        continue;
      }
      throw new ApiError(res.status, parsed);
    }
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.request(method, path, body);
    const text = decoder.decode(res.bytes);
    return (text ? JSON.parse(text) : null) as T;
  }

  /** The service's public key, which tells it from any other at whatever address; null when it answers none. */
  async service(): Promise<string | null> {
    try {
      return (await this.json<Partial<FederationAbout>>('GET', '/federation/v1/about')).public_key ?? null;
    } catch (e) {
      if (e instanceof ApiError) return null;
      throw e;
    }
  }

  // --- accounts ---

  login(username: string, password: string, deviceName: string): Promise<LoginResponse> {
    return this.json('POST', '/login', { username, password, device_name: deviceName } satisfies LoginRequest);
  }

  logout(): Promise<void> {
    return this.json('POST', '/logout');
  }

  /** A setup link's one-time code for a session on this device (design doc: Accounts, setup links). */
  setup(code: string, deviceName: string): Promise<SetupResponse> {
    return this.json('POST', '/setup', { code, device_name: deviceName } satisfies SetupRequest);
  }

  /** A setup link for another device of mine, that takes this vault; it stops the one made before. */
  ownSetupLink(vaultId: number | null): Promise<SetupLinkInfo> {
    return this.json('POST', '/setup-links', { vault_id: vaultId } satisfies OwnSetupLinkRequest);
  }

  register(input: RegisterRequest): Promise<UserInfo> {
    return this.json('POST', '/register', input);
  }

  createInvite(): Promise<InviteResponse> {
    return this.json('POST', '/invites');
  }

  sessions(): Promise<SessionInfo[]> {
    return this.json('GET', '/sessions');
  }

  endSession(id: number): Promise<void> {
    return this.json('DELETE', `/sessions/${id}`);
  }

  me(): Promise<MeResponse> {
    return this.json('GET', '/me');
  }

  // --- vaults and repos ---

  createVault(name: string): Promise<VaultInfo> {
    return this.json('POST', '/vaults', { name });
  }

  setRoot(vaultId: number, repoId: number | null): Promise<VaultInfo> {
    return this.json('PUT', `/vaults/${vaultId}/root`, { repo_id: repoId });
  }

  createRepo(input: {
    url: string;
    branch: string;
    /** `none`: a local path on the service host, accepted only by a service started for tests. */
    auth_kind: 'ssh' | 'https' | 'none';
    username?: string;
    token?: string;
  }): Promise<RepoInfo> {
    return this.json('POST', '/repos', input);
  }

  /** `acceptHistory`: take a repo whose history no longer contains what the service last saw. */
  verifyRepo(repoId: number, acceptHistory = false): Promise<RepoInfo> {
    return this.json('POST', `/repos/${repoId}/verify`, acceptHistory ? { accept_history: true } : undefined);
  }

  /** Change the URL or branch, rotate the deploy key, replace the HTTPS token, or set the size alert step. */
  updateRepo(
    repoId: number,
    change: {
      url?: string;
      branch?: string;
      rotate_key?: boolean;
      username?: string;
      token?: string;
      size_alert_step?: number;
      autosave?: AutosaveMode;
      autosave_idle_minutes?: number;
      ignore?: string;
    },
  ): Promise<RepoInfo> {
    return this.json('PATCH', `/repos/${repoId}`, change);
  }

  /** Disconnect: the service forgets the repo and its credential; the repo itself stays on its host. */
  deleteRepo(repoId: number): Promise<void> {
    return this.json('DELETE', `/repos/${repoId}`);
  }

  addOwner(repoId: number, username: string): Promise<RepoInfo> {
    return this.json('POST', `/repos/${repoId}/owners`, { username });
  }

  removeOwner(repoId: number, username: string): Promise<RepoInfo> {
    return this.json('DELETE', `/repos/${repoId}/owners/${encodeURIComponent(username)}`);
  }

  // --- shares and mounts ---

  /** The other users of this service, for the share dialog. */
  users(): Promise<UsersResponse> {
    return this.json('GET', '/users');
  }

  /** Users of peer services, as `name@server`, for the share dialog. */
  peerUsers(): Promise<PeerUsersResponse> {
    return this.json('GET', '/peers/users');
  }

  createShare(repoId: number, path: string, recipient: string, mode: ShareMode): Promise<OwnedShareInfo> {
    return this.json('POST', '/shares', { repo_id: repoId, path, recipient, mode });
  }

  /** Owner: stop sharing. Recipient: leave. */
  deleteShare(shareId: number): Promise<void> {
    return this.json('DELETE', `/shares/${shareId}`);
  }

  setShareMode(shareId: number, mode: ShareMode): Promise<void> {
    return this.json('PATCH', `/shares/${shareId}`, { mode });
  }

  mountShare(shareId: number, vaultId: number, name: string): Promise<MountInfo> {
    return this.json('POST', `/shares/${shareId}/mounts`, { vault_id: vaultId, name });
  }

  /** Add a share from a user of a peer service to a vault (federation). */
  mountOffer(offerId: number, vaultId: number, name: string): Promise<MountInfo> {
    return this.json('POST', `/offers/${offerId}/mounts`, { vault_id: vaultId, name });
  }

  /** Leave a share from a user of a peer service. */
  leaveOffer(offerId: number): Promise<{ owner_told: boolean }> {
    return this.json('DELETE', `/offers/${offerId}`);
  }

  // --- federation ---

  /** At home: proof of who this user is, for one peer service, good for a minute. */
  assertion(peerId: number): Promise<PeerAssertion> {
    return this.json('POST', `/peers/${peerId}/assertion`);
  }

  /** At a peer service: a session there for an assertion from home. */
  federationSession(assertion: string, deviceName: string): Promise<FederationSession> {
    return this.json('POST', '/federation/v1/session', { assertion, device_name: deviceName });
  }

  renameMount(mountId: number, name: string): Promise<void> {
    return this.json('PATCH', `/mounts/${mountId}`, { name });
  }

  deleteMount(mountId: number): Promise<void> {
    return this.json('DELETE', `/mounts/${mountId}`);
  }

  // --- sync ---

  tree(mountId: number): Promise<TreeResponse> {
    return this.json('GET', `/mounts/${mountId}/tree`);
  }

  async blob(mountId: number, sha: string): Promise<Uint8Array> {
    return (await this.request('GET', `/mounts/${mountId}/blob/${sha}`)).bytes;
  }

  async blobPart(mountId: number, sha: string, offset: number, length: number): Promise<Uint8Array> {
    const path = `/mounts/${mountId}/blob/${sha}?offset=${offset}&length=${length}`;
    return (await this.patiently(() => this.request('GET', path))).bytes;
  }

  /**
   * A file too large to send inline, raw and in pieces, under the sha it has:
   * a change then names it by that (design doc: Commit request, large files).
   * Goes on where an upload that broke off ended, as the service says where.
   */
  async upload(mountId: number, sha: string, content: Uint8Array, o: PieceOptions): Promise<void> {
    const size = content.byteLength;
    let offset = 0;
    let moved = 0;
    for (;;) {
      o.progress?.(offset);
      const path = `/mounts/${mountId}/blobs/${sha}?size=${size}&offset=${offset}`;
      const piece = content.subarray(offset, offset + o.pieceBytes);
      try {
        const answer = await this.patiently(() => this.json<PieceResponse | UploadResponse>('POST', path, piece));
        if ('sha' in answer) return;
        offset = answer.received;
        moved = 0;
      } catch (e) {
        if (!(e instanceof ApiError) || e.code !== 'upload_offset' || e.received === null) throw e;
        if (++moved > MAX_OFFSET_ANSWERS) throw e;
        offset = e.received;
      }
    }
  }

  /** Once more when there was no answer at all, as on a phone that changes networks. */
  private async patiently<T>(send: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await send();
      } catch (e) {
        if (e instanceof ApiError || attempt > PIECE_RETRIES) throw e;
        await this.wait(attempt * 1000);
      }
    }
  }

  /** A device's changes, into the service's working copy (design doc: Working copy and Save). */
  changes(mountId: number, request: CommitRequest): Promise<CommitResponse> {
    return this.json('POST', `/mounts/${mountId}/changes`, request);
  }

  /** Commit the mount's unsaved changes to its repo's branch; with `paths`, only those. */
  save(mountId: number, request?: SaveRequest): Promise<SaveResponse> {
    return this.json('POST', `/mounts/${mountId}/save`, request);
  }

  /** What a save of the mount would commit, and who changed each file. */
  unsaved(mountId: number): Promise<UnsavedResponse> {
    return this.json('GET', `/mounts/${mountId}/unsaved`);
  }

  /** Put unsaved files back as they are on the branch, for every device. */
  revert(mountId: number, request: RevertRequest): Promise<RevertResponse> {
    return this.json('POST', `/mounts/${mountId}/revert`, request);
  }

  /** Each mount's working copy and unsaved count, for automatic sync to check between syncs. */
  heads(vaultId: number): Promise<HeadsResponse> {
    return this.json('GET', `/vaults/${vaultId}/heads`);
  }

  // --- live co-editing ---

  /** The live document of a Markdown note in a mount (design doc: Live co-editing). */
  live(mountId: number, path: string): Promise<LiveResponse> {
    return this.json('POST', `/mounts/${mountId}/live`, { path } satisfies LiveRequest);
  }
}

/**
 * A warning for a service URL that sends the password and session token in
 * clear: plain HTTP to anything but this device. Never a refusal, since a
 * service on one's own LAN is reached that way by choice.
 */
export function plainHttpWarning(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:') return null;
  if (['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) return null;
  return t('http.warning');
}

/** Native in Obsidian 1.15's Chrome 150, Safari 18.2 and Android WebView 140. */
type NativeBase64 = Uint8Array & { toBase64?: () => string };

/**
 * Base64 without Buffer, which Obsidian mobile does not have: natively where
 * the runtime has it, else through a binary string in 32 KB chunks.
 */
export function toBase64(bytes: Uint8Array): string {
  const native = (bytes as NativeBase64).toBase64;
  if (native) return native.call(bytes);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

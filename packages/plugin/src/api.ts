import {
  type AutosaveMode,
  CLIENT_VERSION_HEADER,
  type CommitRequest,
  type CommitResponse,
  decodeBlobBatch,
  type ErrorResponse,
  type FederationAbout,
  type FederationSession,
  type HeadsResponse,
  type InviteResponse,
  LIMITS,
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
  type SnapshotInfo,
  type SnapshotPieceResponse,
  type SnapshotRequest,
  type TreeResponse,
  type UnsavedResponse,
  type UploadResponse,
  type UserInfo,
  type UsersResponse,
  type VaultInfo,
} from '@vault-collab/shared';
import { t } from './i18n/index.ts';
import type { PieceOptions, SyncApi } from './sync/types.ts';

export interface HttpRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  /** JSON as text, or the raw bytes of a file for an upload. */
  body?: string | Uint8Array<ArrayBuffer>;
}

export interface HttpResponse {
  status: number;
  bytes: Uint8Array;
}

/** In the plugin, this is requestUrl of Obsidian. In tests, it is the service app itself. */
export type Transport = (request: HttpRequest) => Promise<HttpResponse>;

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly paths: string[];
  /** For `upload_offset`: the position where the next piece starts. */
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

const RATE_LIMIT_RETRIES = 5;

/** For network errors. */
const PIECE_RETRIES = 2;
/** The service can give a different offset for an upload without a new piece. After this number, it is an error. */
const MAX_OFFSET_ANSWERS = 5;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class ApiClient implements SyncApi {
  /** The client sends it with each request, for the admin page. The plugin sets it one time, when it loads. */
  static version: string | null = null;
  baseUrl: string;
  token: string | null;
  /**
   * Federation: makes a new session at a peer service, where the user never logs
   * in, and returns its token. The client uses this when there is no session, or
   * when the service ended it. It then sends the request one more time.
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

  /** A Uint8Array body goes as raw bytes, and all other bodies go as JSON. */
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
        // the body is not a JSON error
      }
      // Thus a large first sync becomes slower, but does not stop.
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

  /** The public key of the service. It identifies the service at all addresses. Null when the service gives no key. */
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

  setup(code: string, deviceName: string): Promise<SetupResponse> {
    return this.json('POST', '/setup', { code, device_name: deviceName } satisfies SetupRequest);
  }

  /** For a different device of this user. A new link cancels the previous link. */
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
    /** `none`: a local path on the service host. Only a service that was started for tests accepts it. */
    auth_kind: 'ssh' | 'https' | 'none';
    username?: string;
    token?: string;
  }): Promise<RepoInfo> {
    return this.json('POST', '/repos', input);
  }

  /** `acceptHistory`: accept a repo if its history does not contain the last commit that the service saw. */
  verifyRepo(repoId: number, acceptHistory = false): Promise<RepoInfo> {
    return this.json('POST', `/repos/${repoId}/verify`, acceptHistory ? { accept_history: true } : undefined);
  }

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
      lfs_types?: string[] | null;
    },
  ): Promise<RepoInfo> {
    return this.json('PATCH', `/repos/${repoId}`, change);
  }

  /** The repo stays on its host. */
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

  users(): Promise<UsersResponse> {
    return this.json('GET', '/users');
  }

  /** As `name@server`. */
  peerUsers(): Promise<PeerUsersResponse> {
    return this.json('GET', '/peers/users');
  }

  createShare(repoId: number, path: string, recipient: string, mode: ShareMode): Promise<OwnedShareInfo> {
    return this.json('POST', '/shares', { repo_id: repoId, path, recipient, mode });
  }

  /** Owner: stop the share. Recipient: leave it. */
  deleteShare(shareId: number): Promise<void> {
    return this.json('DELETE', `/shares/${shareId}`);
  }

  setShareMode(shareId: number, mode: ShareMode): Promise<void> {
    return this.json('PATCH', `/shares/${shareId}`, { mode });
  }

  mountShare(shareId: number, vaultId: number, name: string): Promise<MountInfo> {
    return this.json('POST', `/shares/${shareId}/mounts`, { vault_id: vaultId, name });
  }

  mountOffer(offerId: number, vaultId: number, name: string): Promise<MountInfo> {
    return this.json('POST', `/offers/${offerId}/mounts`, { vault_id: vaultId, name });
  }

  leaveOffer(offerId: number): Promise<{ owner_told: boolean }> {
    return this.json('DELETE', `/offers/${offerId}`);
  }

  // --- federation ---

  /** At the home service: proof of the identity of this user for one peer service. */
  assertion(peerId: number): Promise<PeerAssertion> {
    return this.json('POST', `/peers/${peerId}/assertion`);
  }

  /** At a peer service: get a session there for an assertion from the home service. */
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

  /**
   * Many small files in one request (docs/design/api.md, Many files in one
   * request). The answer does not contain all the files. A service that does not
   * have the route gives 404.
   */
  async blobs(mountId: number, shas: readonly string[]): Promise<Map<string, Uint8Array>> {
    return decodeBlobBatch((await this.request('GET', `/mounts/${mountId}/blobs?shas=${shas.join(',')}`)).bytes);
  }

  async blobPart(mountId: number, sha: string, offset: number, length: number): Promise<Uint8Array> {
    const path = `/mounts/${mountId}/blob/${sha}?offset=${offset}&length=${length}`;
    return (await this.patiently(() => this.request('GET', path))).bytes;
  }

  /**
   * Uploads raw bytes in pieces (docs/design/large-files.md). If an upload
   * stopped, the next one continues at the position that the service gives.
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

  /** Tries again when there was no answer, for example on a phone that changes networks. */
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

  /** The changes go to the working copy of the service (docs/design/working-copy.md). */
  changes(mountId: number, request: CommitRequest): Promise<CommitResponse> {
    return this.json('POST', `/mounts/${mountId}/changes`, request);
  }

  save(mountId: number, request?: SaveRequest): Promise<SaveResponse> {
    return this.json('POST', `/mounts/${mountId}/save`, request);
  }

  unsaved(mountId: number): Promise<UnsavedResponse> {
    return this.json('GET', `/mounts/${mountId}/unsaved`);
  }

  /** Change unsaved files back to the version on the branch, for all devices. */
  revert(mountId: number, request: RevertRequest): Promise<RevertResponse> {
    return this.json('POST', `/mounts/${mountId}/revert`, request);
  }

  heads(vaultId: number): Promise<HeadsResponse> {
    return this.json('GET', `/vaults/${vaultId}/heads`);
  }

  // --- web pages (docs/design/web-pages.md) ---

  /**
   * Sends an encrypted page in pieces, as a large file. If an answer is lost,
   * the next piece starts at the position that the service gives.
   */
  async uploadSnapshot(
    sealed: Uint8Array,
    expiresDays: number | null,
    progress?: (sent: number) => void,
  ): Promise<SnapshotInfo> {
    const size = sealed.byteLength;
    const page = await this.json<SnapshotInfo>('POST', '/snapshots', {
      size_bytes: size,
      expires_days: expiresDays,
    } satisfies SnapshotRequest);
    let offset = 0;
    let moved = 0;
    while (offset < size) {
      progress?.(offset);
      const path = `/snapshots/${page.id}/data?offset=${offset}`;
      const piece = sealed.subarray(offset, offset + LIMITS.pieceBytes);
      try {
        offset = (await this.patiently(() => this.json<SnapshotPieceResponse>('POST', path, piece))).received;
        moved = 0;
      } catch (e) {
        if (!(e instanceof ApiError) || e.code !== 'upload_offset' || e.received === null) throw e;
        if (++moved > MAX_OFFSET_ANSWERS) throw e;
        offset = e.received;
      }
    }
    progress?.(size);
    return page;
  }

  deleteSnapshot(id: string): Promise<void> {
    return this.json('DELETE', `/snapshots/${encodeURIComponent(id)}`);
  }

  // --- live co-editing ---

  live(mountId: number, path: string): Promise<LiveResponse> {
    return this.json('POST', `/mounts/${mountId}/live`, { path } satisfies LiveRequest);
  }
}

/**
 * A warning for a service URL that sends the password and the session token
 * without encryption. The plugin does not reject the URL, because a user can
 * select plain HTTP for a service on their own LAN.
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

/** Not all runtimes have this method. */
type NativeBase64 = Uint8Array & { toBase64?: () => string };

/** Base64 without Buffer, which Obsidian mobile does not have. */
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

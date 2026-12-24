import {
  type AutosaveMode,
  CLIENT_VERSION_HEADER,
  type CommitRequest,
  type CommitResponse,
  type DeletedResponse,
  decodeBlobBatch,
  type ErrorResponse,
  type FederationAbout,
  type FederationSession,
  type FileHistoryResponse,
  type HeadsResponse,
  type IgnoredRequest,
  type IgnoredResponse,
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
  outdatedSide,
  type PeerAssertion,
  type PeerUsersResponse,
  type PieceResponse,
  PROTOCOL,
  PROTOCOL_HEADER,
  parseProtocol,
  protocolHeader,
  type RegisterRequest,
  type RepoInfo,
  type RestoreFile,
  type RestoreRequest,
  type RestoreResponse,
  type RevertRequest,
  type RevertResponse,
  type SavedCommitsResponse,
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
  type SnapshotShare,
  type SnapshotUpdateRequest,
  type TreeResponse,
  type UndoRequest,
  type UnsavedResponse,
  type UploadResponse,
  type UserInfo,
  type UsersResponse,
  type VaultInfo,
} from '@vault-collab/shared';
import { ApiError } from './api-error.ts';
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
  /** The names are in lower case. */
  headers?: Record<string, string>;
}

/** In the plugin, this is requestUrl of Obsidian. In tests, it is the service app itself. */
export type Transport = (request: HttpRequest) => Promise<HttpResponse>;

const decoder = new TextDecoder();

const RATE_LIMIT_RETRIES = 5;

/** For network errors. */
const PIECE_RETRIES = 2;
/** The service can give a different offset for an upload without a new piece. After this number, it is an error. */
const MAX_OFFSET_ANSWERS = 5;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The maximum of the service for one request. */
const MAX_ASKED_PATHS = 10_000;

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
  /** Only a test changes it. */
  protocol = PROTOCOL;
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
    const headers: Record<string, string> = { [PROTOCOL_HEADER]: protocolHeader(this.protocol) };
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
      if (res.status < 400) {
        this.checkProtocol(res);
        return res;
      }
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

  /**
   * The service rejects a plugin that is too old. This is for the opposite: a
   * service from before the version that this plugin needs. Thus no answer of
   * such a service changes a file.
   */
  private checkProtocol(res: HttpResponse): void {
    const side = outdatedSide(this.protocol, parseProtocol(res.headers?.[PROTOCOL_HEADER]));
    if (!side) return;
    const outdated = side === 'own' ? 'client' : 'service';
    throw new ApiError(426, { error: 'protocol_version', message: `the ${outdated} is too old`, outdated });
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.request(method, path, body);
    const text = decoder.decode(res.bytes);
    return (text ? JSON.parse(text) : null) as T;
  }

  /** The public key of the service. It identifies the service at all addresses. */
  async service(): Promise<string> {
    return (await this.json<FederationAbout>('GET', '/federation/v1/about')).public_key;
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
   * request). The answer does not contain all the files.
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
  upload(mountId: number, sha: string, content: Uint8Array, o: PieceOptions): Promise<void> {
    return this.inPieces(async (offset) => {
      o.progress?.(offset);
      const path = `/mounts/${mountId}/blobs/${sha}?size=${content.byteLength}&offset=${offset}`;
      const piece = content.subarray(offset, offset + o.pieceBytes);
      const answer = await this.json<PieceResponse | UploadResponse>('POST', path, piece);
      return 'sha' in answer ? null : answer.received;
    });
  }

  /** `send` returns the position of the next piece, or null after the last one. The service can give a different position. */
  private async inPieces(send: (offset: number) => Promise<number | null>): Promise<void> {
    let moved = 0;
    for (let next: number | null = 0; next !== null; ) {
      const offset: number = next;
      try {
        next = await this.patiently(() => send(offset));
        moved = 0;
      } catch (e) {
        if (!(e instanceof ApiError) || e.code !== 'upload_offset' || e.received === null) throw e;
        if (++moved > MAX_OFFSET_ANSWERS) throw e;
        next = e.received;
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

  async ignored(mountId: number, paths: readonly string[]): Promise<string[]> {
    const ignored: string[] = [];
    for (let i = 0; i < paths.length; i += MAX_ASKED_PATHS) {
      const request = { paths: paths.slice(i, i + MAX_ASKED_PATHS) } satisfies IgnoredRequest;
      ignored.push(...(await this.json<IgnoredResponse>('POST', `/mounts/${mountId}/ignored`, request)).paths);
    }
    return ignored;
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

  // --- history (docs/design/history.md) ---

  fileHistory(mountId: number, path: string): Promise<FileHistoryResponse> {
    return this.json('GET', `/mounts/${mountId}/history?path=${encodeURIComponent(path)}`);
  }

  deletedFiles(mountId: number): Promise<DeletedResponse> {
    return this.json('GET', `/mounts/${mountId}/deleted`);
  }

  savedCommits(mountId: number): Promise<SavedCommitsResponse> {
    return this.json('GET', `/mounts/${mountId}/commits`);
  }

  async oldFile(mountId: number, commit: string, path: string): Promise<Uint8Array> {
    const url = `/mounts/${mountId}/history/${commit}/file?path=${encodeURIComponent(path)}`;
    return (await this.request('GET', url)).bytes;
  }

  restore(mountId: number, files: RestoreFile[]): Promise<RestoreResponse> {
    return this.json('POST', `/mounts/${mountId}/restore`, { files } satisfies RestoreRequest);
  }

  undo(mountId: number, commit: string): Promise<RestoreResponse> {
    return this.json('POST', `/mounts/${mountId}/undo`, { commit } satisfies UndoRequest);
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
    share: SnapshotShare,
    progress?: (sent: number) => void,
  ): Promise<SnapshotInfo> {
    const page = await this.json<SnapshotInfo>('POST', '/snapshots', {
      size_bytes: sealed.byteLength,
      expires_days: expiresDays,
      share,
    } satisfies SnapshotRequest);
    await this.sendSnapshot(page.id, sealed, progress);
    return page;
  }

  /** The page has its old content until the last piece is at the service. */
  async updateSnapshot(id: string, sealed: Uint8Array, progress?: (sent: number) => void): Promise<void> {
    const update = await this.json<SnapshotInfo>('POST', `/snapshots/${encodeURIComponent(id)}/update`, {
      size_bytes: sealed.byteLength,
    } satisfies SnapshotUpdateRequest);
    await this.sendSnapshot(update.id, sealed, progress);
  }

  private async sendSnapshot(id: string, sealed: Uint8Array, progress?: (sent: number) => void): Promise<void> {
    const size = sealed.byteLength;
    await this.inPieces(async (offset) => {
      if (offset >= size) return null;
      progress?.(offset);
      const piece = sealed.subarray(offset, offset + LIMITS.pieceBytes);
      return (await this.json<SnapshotPieceResponse>('POST', `/snapshots/${id}/data?offset=${offset}`, piece)).received;
    });
    progress?.(size);
  }

  /** The devices of the user get it with /me. */
  setSnapshotShare(id: string, share: SnapshotShare): Promise<void> {
    return this.json('PUT', `/snapshots/${encodeURIComponent(id)}/share`, share);
  }

  deleteSnapshot(id: string): Promise<void> {
    return this.json('DELETE', `/snapshots/${encodeURIComponent(id)}`);
  }

  // --- live co-editing ---

  live(mountId: number, path: string): Promise<LiveResponse> {
    return this.json('POST', `/mounts/${mountId}/live`, { path } satisfies LiveRequest);
  }
}

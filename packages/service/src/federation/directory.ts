import type { FederationUser, PeerUsersResponse } from '@vault-colab/shared';
import type { Db } from '../db.ts';
import { activePeers } from '../store/peers.ts';
import type { PeerRow } from '../store/rows.ts';
import { localDirectory as localUsers } from '../store/users.ts';
import type { Federation } from './peering.ts';
import { fetchPeer } from './sign.ts';

// The directory (design doc: Federation between services): every active user
// of a service is listed to its peers, so a user can pick a recipient on
// another service by name. Fetched from each peer at most once a minute.

const CACHE_MS = 60_000;
/** More than any one service has; a peer's list is cut there. */
const MAX_USERS = 10_000;
const USERNAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{1,38}$/;

/** GET /federation/v1/users: this service's own active users. */
export function localDirectory(db: Db): FederationUser[] {
  return localUsers<FederationUser>(db);
}

/** A peer's answer, with anything that is not a user left out. */
function checked(answer: unknown): FederationUser[] {
  if (!Array.isArray(answer)) return [];
  return answer
    .filter(
      (u): u is FederationUser =>
        typeof u?.username === 'string' &&
        USERNAME.test(u.username) &&
        typeof u.author_name === 'string' &&
        u.author_name.length <= 200 &&
        /^\P{Cc}*$/u.test(u.author_name + u.author_email) &&
        typeof u.author_email === 'string' &&
        u.author_email.length <= 254,
    )
    .slice(0, MAX_USERS)
    .map((u) => ({ username: u.username, author_name: u.author_name, author_email: u.author_email }));
}

export class Directory {
  private readonly cache = new Map<number, { at: number; users: Promise<FederationUser[]> }>();

  private readonly f: Federation;
  private readonly cacheMs: number;

  constructor(f: Federation, cacheMs = CACHE_MS) {
    this.f = f;
    this.cacheMs = cacheMs;
  }

  /** One peer's users, from the cache when it is younger than a minute. Throws when the peer cannot answer. */
  users(peer: PeerRow): Promise<FederationUser[]> {
    const hit = this.cache.get(peer.id);
    if (hit && Date.now() - hit.at < this.cacheMs) return hit.users;
    const users = fetchPeer(this.f.identity, peer, 'GET', '/federation/v1/users').then(checked);
    const entry = { at: Date.now(), users };
    this.cache.set(peer.id, entry);
    // A failed fetch is not kept: the next request tries again.
    users.catch(() => {
      if (this.cache.get(peer.id) === entry) this.cache.delete(peer.id);
    });
    return users;
  }

  /** Every active peer's users, as `name@server`; peers that did not answer are named. */
  async all(): Promise<PeerUsersResponse> {
    const peers = activePeers(this.f.db);
    const results = await Promise.allSettled(peers.map((p) => this.users(p)));
    const out: PeerUsersResponse = { users: [], unreachable: [] };
    results.forEach((r, i) => {
      const peer = peers[i]!;
      if (r.status === 'rejected') out.unreachable.push(peer.name);
      else {
        for (const u of r.value) out.users.push({ address: `${u.username}@${peer.name}`, author_name: u.author_name });
      }
    });
    return out;
  }
}

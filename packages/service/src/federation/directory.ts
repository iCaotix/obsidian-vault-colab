import type { FederationUser, PeerUsersResponse } from '@vault-colab/shared';
import type { Db } from '../db.ts';
import { activePeers } from '../store/peers.ts';
import type { PeerRow } from '../store/rows.ts';
import { localDirectory as localUsers } from '../store/users.ts';
import type { Federation } from './peering.ts';
import { fetchPeer } from './sign.ts';

// The directory (design doc: Federation between services). Each service gives
// the list of its active users to its peers. Thus a user can select a recipient
// on a different service by name. The service fetches the list from each peer
// with a maximum of one time each minute.

const CACHE_MS = 60_000;
/** This is more users than one service has. A longer list from a peer is cut at this number. */
const MAX_USERS = 10_000;
const USERNAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{1,38}$/;

/** GET /federation/v1/users: the active users of this service. */
export function localDirectory(db: Db): FederationUser[] {
  return localUsers<FederationUser>(db);
}

/** The answer of a peer, without the items that are not valid users. */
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

  /** The users of one peer, from the cache if it is less than one minute old. Throws when the peer does not answer. */
  users(peer: PeerRow): Promise<FederationUser[]> {
    const hit = this.cache.get(peer.id);
    if (hit && Date.now() - hit.at < this.cacheMs) return hit.users;
    const users = fetchPeer(this.f.identity, peer, 'GET', '/federation/v1/users').then(checked);
    const entry = { at: Date.now(), users };
    this.cache.set(peer.id, entry);
    // Do not keep an unsuccessful fetch. The next request tries again.
    users.catch(() => {
      if (this.cache.get(peer.id) === entry) this.cache.delete(peer.id);
    });
    return users;
  }

  /** The users of all the active peers, as `name@server`, and the names of the peers that did not answer. */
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

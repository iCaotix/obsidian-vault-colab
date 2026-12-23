// The version of the protocol (docs/design/api.md, Versions). The plugin, the
// services and the admin page send it in a header, with each request and each
// answer.

export interface ProtocolRange {
  version: number;
  /** The oldest version on the other side with which this side can operate. */
  oldest: number;
}

/**
 * Increase `version` when a side can do something new that the other side must
 * know. Set `oldest` to it when a side with an older version loses data or shows
 * incorrect data.
 */
export const PROTOCOL: ProtocolRange = { version: 1, oldest: 1 };

/** For example `3/2`: version 3, and the oldest version is 2. */
export const PROTOCOL_HEADER = 'x-vault-collab-protocol';

export const protocolHeader = ({ version, oldest }: ProtocolRange): string => `${version}/${oldest}`;

/** Releases without the header use version 1. */
export function parseProtocol(header: string | null | undefined): ProtocolRange {
  const parts = /^(\d{1,6})\/(\d{1,6})$/.exec(header ?? '');
  return parts ? { version: Number(parts[1]), oldest: Number(parts[2]) } : { version: 1, oldest: 1 };
}

/** The side that must be updated first. Null when the two sides can operate together. */
export function outdatedSide(own: ProtocolRange, other: ProtocolRange): 'own' | 'other' | null {
  if (other.version < own.oldest) return 'other';
  return own.version < other.oldest ? 'own' : null;
}

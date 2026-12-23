import { describe, expect, it } from 'vitest';
import { outdatedSide, PROTOCOL, parseProtocol, protocolHeader } from '../src/index.ts';

describe('the version of the protocol', () => {
  it('goes through the header, and is 1 without a correct header', () => {
    expect(parseProtocol(protocolHeader({ version: 12, oldest: 7 }))).toEqual({ version: 12, oldest: 7 });
    for (const bad of [undefined, null, '', '3', '3/', 'a/b', '3/2/1', '-1/1']) {
      expect(parseProtocol(bad), String(bad)).toEqual({ version: 1, oldest: 1 });
    }
    expect(PROTOCOL.oldest).toBeLessThanOrEqual(PROTOCOL.version);
  });

  it('tells the side that must be updated', () => {
    const own = { version: 5, oldest: 3 };
    expect(outdatedSide(own, { version: 3, oldest: 1 })).toBeNull();
    expect(outdatedSide(own, { version: 9, oldest: 5 })).toBeNull();
    expect(outdatedSide(own, { version: 2, oldest: 1 })).toBe('other');
    expect(outdatedSide(own, { version: 9, oldest: 6 })).toBe('own');
  });
});

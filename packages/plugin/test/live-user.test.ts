import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/api.ts';
import { hslToHex, liveRefused, liveUser } from '../src/live/user.ts';

// The identity of the user in a live note (live/user.ts).

describe('liveUser', () => {
  it('gives each person one color, the same on all devices, and the name that the others see', () => {
    expect(liveUser('alice')).toEqual(liveUser('alice'));
    expect(liveUser('alice').color).not.toBe(liveUser('bob').color);
    // At a peer: the name at that service, in the color of the name at the home service.
    const there = liveUser('alice@alices-server', 'alice');
    expect(there).toEqual({ ...liveUser('alice'), name: 'alice@alices-server' });
    expect(there.color).toMatch(/^#[0-9a-f]{6}$/);
    expect(there.colorLight).toBe(`${there.color}33`);
  });

  it('changes HSL into hex', () => {
    expect(hslToHex(0, 1, 0.5)).toBe('#ff0000');
    expect(hslToHex(120, 1, 0.5)).toBe('#00ff00');
    expect(hslToHex(0, 0, 1)).toBe('#ffffff');
  });
});

describe('liveRefused', () => {
  it('separates a rejection, after which the note is not live, from a missing connection', () => {
    expect(liveRefused(new ApiError(403, { error: 'forbidden', message: 'no' }))).toBe(true);
    expect(liveRefused(new ApiError(503, null))).toBe(false);
    expect(liveRefused(new Error('too_many_documents'))).toBe(true);
    expect(liveRefused(new Error('socket closed'))).toBe(false);
    expect(liveRefused('nonsense')).toBe(false);
  });
});

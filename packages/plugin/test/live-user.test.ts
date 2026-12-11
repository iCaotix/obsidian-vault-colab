import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/api.ts';
import { hslToHex, liveRefused, liveUser } from '../src/live/user.ts';

// Who one is in a live note (live/user.ts).

describe('liveUser', () => {
  it('gives each person one colour, the same on every device, and the name shown', () => {
    expect(liveUser('alice')).toEqual(liveUser('alice'));
    expect(liveUser('alice').color).not.toBe(liveUser('bob').color);
    // At a peer: the name there, in the colour of the name at home.
    const there = liveUser('alice@alices-server', 'alice');
    expect(there).toEqual({ ...liveUser('alice'), name: 'alice@alices-server' });
    expect(there.color).toMatch(/^#[0-9a-f]{6}$/);
    expect(there.colorLight).toBe(`${there.color}33`);
  });

  it('turns HSL into hex', () => {
    expect(hslToHex(0, 1, 0.5)).toBe('#ff0000');
    expect(hslToHex(120, 1, 0.5)).toBe('#00ff00');
    expect(hslToHex(0, 0, 1)).toBe('#ffffff');
  });
});

describe('liveRefused', () => {
  it('tells a refusal, which leaves the note not live, from a service out of reach', () => {
    expect(liveRefused(new ApiError(403, { error: 'forbidden', message: 'no' }))).toBe(true);
    expect(liveRefused(new ApiError(503, null))).toBe(false);
    expect(liveRefused(new Error('too_many_documents'))).toBe(true);
    expect(liveRefused(new Error('socket closed'))).toBe(false);
    expect(liveRefused('nonsense')).toBe(false);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutoSync, type AutoSyncHost } from '../src/sync/auto.ts';

// Automatic sync's timing, with fake timers: when it syncs, and that one
// sync runs at a time.

const times = { afterChangeMs: 5_000, checkMs: 30_000, fullMs: 300_000 };

function host(overrides: Partial<AutoSyncHost> = {}) {
  const calls = { sync: 0, moved: 0 };
  let finish: (wrote: string[]) => void = () => {};
  const h: AutoSyncHost & { calls: typeof calls; finish: (wrote?: string[]) => void; slow: boolean } = {
    calls,
    slow: false,
    enabled: () => true,
    sync: () => {
      calls.sync++;
      if (!h.slow) return Promise.resolve([]);
      return new Promise((resolve) => {
        finish = resolve;
      });
    },
    moved: async () => {
      calls.moved++;
      return false;
    },
    finish: (wrote = []) => finish(wrote),
    ...overrides,
  };
  return h;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('automatic sync', () => {
  it('syncs once, 5 seconds after the last of several changes', async () => {
    const h = host();
    const auto = new AutoSync(h, times);
    auto.changed('a.md');
    await vi.advanceTimersByTimeAsync(4_000);
    auto.changed('b.md');
    await vi.advanceTimersByTimeAsync(4_000);
    expect(h.calls.sync).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.calls.sync).toBe(1);
  });

  it("syncs when a check finds another device's change, and only then", async () => {
    let moved = false;
    const h = host({ moved: async () => moved });
    const auto = new AutoSync(h, times);
    auto.start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.calls.sync).toBe(0);
    moved = true;
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.calls.sync).toBe(1);
    auto.stop();
  });

  it('syncs every 5 minutes in any case, and at once when asked', async () => {
    const h = host();
    const auto = new AutoSync(h, times);
    auto.start();
    auto.now();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.calls.sync).toBe(1);
    await vi.advanceTimersByTimeAsync(300_000);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.calls.sync).toBe(2);
    auto.stop();
  });

  it('runs one sync at a time, and another after it for a change it did not write itself', async () => {
    const h = host();
    h.slow = true;
    const auto = new AutoSync(h, times);
    auto.now();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.calls.sync).toBe(1);
    // During the sync: its own write, and a change the user made.
    auto.changed('pulled.md');
    auto.changed('typed.md');
    auto.now();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.calls.sync).toBe(1);
    h.finish(['pulled.md']);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.calls.sync).toBe(2);
  });

  it("starts no sync for the sync's own writes", async () => {
    const h = host();
    h.slow = true;
    const auto = new AutoSync(h, times);
    auto.now();
    await vi.advanceTimersByTimeAsync(1);
    auto.changed('pulled.md');
    h.finish(['pulled.md']);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.calls.sync).toBe(1);
  });

  it('does nothing while it is off, or Obsidian is in the background', async () => {
    const h = host({ enabled: () => false, moved: async () => true });
    const auto = new AutoSync(h, times);
    auto.start();
    auto.changed('a.md');
    auto.now();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(h.calls).toEqual({ sync: 0, moved: 0 });
    auto.stop();
  });
});

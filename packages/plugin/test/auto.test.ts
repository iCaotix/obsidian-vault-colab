import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutoSync, type AutoSyncHost } from '../src/sync/auto.ts';

const times = { afterChangeMs: 5_000, afterEventMs: 1_000, checkMs: 30_000, fullMs: 300_000 };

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
    failed: () => false,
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
  it('syncs one time, 5 seconds after the last of some changes', async () => {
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

  it('uses the delay from the setting, starting with the next change', async () => {
    const h = host();
    const auto = new AutoSync(h, times);
    auto.setChangeDelay(30_000);
    auto.changed('a.md');
    await vi.advanceTimersByTimeAsync(29_000);
    expect(h.calls.sync).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.calls.sync).toBe(1);
    // The defaults do not change for other tests.
    expect(times.afterChangeMs).toBe(5_000);
  });

  it('syncs when a check finds a change from a different device, and only then', async () => {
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

  it('syncs at intervals of 5 minutes in all conditions, and immediately when asked', async () => {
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

  it('runs one sync at a time, and a second one for a change that the sync did not write', async () => {
    const h = host();
    h.slow = true;
    const auto = new AutoSync(h, times);
    auto.now();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.calls.sync).toBe(1);
    // During the sync: a file that the sync wrote, and a change by the user.
    auto.changed('pulled.md');
    auto.changed('typed.md');
    auto.now();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.calls.sync).toBe(1);
    h.finish(['pulled.md']);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.calls.sync).toBe(2);
  });

  it('starts no sync for files that the sync wrote', async () => {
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

  it('does nothing while it is off, or while Obsidian is in the background', async () => {
    const h = host({ enabled: () => false, moved: async () => true });
    const auto = new AutoSync(h, times);
    auto.start();
    auto.changed('a.md');
    auto.now();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(h.calls).toEqual({ sync: 0, moved: 0 });
    auto.stop();
  });

  it('makes one sync for a group of events, one second after the first event', async () => {
    const h = host();
    const auto = new AutoSync(h, times);
    auto.remoteChanged();
    await vi.advanceTimersByTimeAsync(500);
    auto.remoteChanged();
    auto.remoteChanged();
    await vi.advanceTimersByTimeAsync(600);
    expect(h.calls.sync).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.calls.sync).toBe(1);
  });

  it('does checks only while the device gets no events, and one time when the events start again', async () => {
    const h = host();
    const auto = new AutoSync(h, times);
    auto.start();
    auto.eventsConnected(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.calls.moved).toBe(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.calls.moved).toBe(1);
    auto.eventsConnected(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.calls.moved).toBe(2);
    auto.stop();
  });

  it('sends the changes of a sync that had an error when the events start again', async () => {
    let failed = true;
    const h = host({ failed: () => failed });
    const auto = new AutoSync(h, times);
    auto.start();
    auto.eventsConnected(false);
    auto.changed('a.md');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.calls.sync).toBe(1);
    auto.eventsConnected(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.calls.sync).toBe(2);
    failed = false;
    auto.eventsConnected(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.calls.sync).toBe(2);
    auto.stop();
  });

  it('syncs again when the events started during a sync that had an error', async () => {
    let failed = false;
    const h = host({ failed: () => failed });
    h.slow = true;
    const auto = new AutoSync(h, times);
    auto.now();
    await vi.advanceTimersByTimeAsync(1);
    auto.eventsConnected(true);
    failed = true;
    h.finish();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.calls.sync).toBe(2);
    // There was no check during this one. Thus an error does not make an endless sequence.
    h.finish();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.calls.sync).toBe(2);
  });

  it('syncs again after the current sync for an event that occurred during it', async () => {
    const h = host();
    h.slow = true;
    const auto = new AutoSync(h, times);
    auto.now();
    await vi.advanceTimersByTimeAsync(1);
    auto.remoteChanged();
    h.finish();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.calls.sync).toBe(2);
  });
});

// Runs the tests one by one and records the name of each test before it starts.
// Thus, if a test closes Obsidian, its name is known, and the next run
// continues after it. This code does not use Obsidian.

export type Facts = Record<string, unknown>;

export interface Test {
  id: string;
  title: string;
  /** Returns the results. `stage` gives the name of the current part, because Obsidian can close during it. */
  run(stage: (name: string) => Promise<void>): Promise<Facts>;
  /** If a test takes longer than this, that is also a result. */
  timeoutMs?: number;
}

export interface Result {
  id: string;
  outcome: 'ok' | 'failed' | 'no answer' | 'Obsidian closed';
  /** The last part that the test started, if it has more than one part. */
  stage?: string;
  ms?: number;
  facts?: Facts;
  error?: string;
}

export interface Progress {
  started: string;
  results: Result[];
  running: { id: string; stage?: string } | null;
}

export interface Store {
  load(): Promise<Progress | null>;
  /** The data is on the disk when the promise resolves. */
  save(progress: Progress): Promise<void>;
}

const TIMEOUT_MS = 3 * 60_000;
const NO_ANSWER = Symbol('no answer');

/** If a test still has the mark for a test in progress, it was interrupted: Obsidian crashed, or the user closed it. */
export function closeOff(progress: Progress): Result | null {
  if (!progress.running) return null;
  const { id, stage } = progress.running;
  const result: Result = { id, outcome: 'Obsidian closed', stage };
  progress.results.push(result);
  progress.running = null;
  return result;
}

export async function runTests(tests: readonly Test[], store: Store, show: (text: string) => void): Promise<Progress> {
  const progress = (await store.load()) ?? { started: new Date().toISOString(), results: [], running: null };
  closeOff(progress);
  await store.save(progress);
  for (const [i, test] of tests.entries()) {
    if (progress.results.some((r) => r.id === test.id)) continue;
    show(`${i + 1} of ${tests.length}: ${test.title}`);
    const running: NonNullable<Progress['running']> = { id: test.id };
    progress.running = running;
    await store.save(progress);
    const stage = async (name: string) => {
      running.stage = name;
      show(`${i + 1} of ${tests.length}: ${test.title} (${name})`);
      await store.save(progress);
    };
    const from = performance.now();
    const result: Result = { id: test.id, outcome: 'ok' };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const late = new Promise<typeof NO_ANSWER>((resolve) => {
        timer = setTimeout(() => resolve(NO_ANSWER), test.timeoutMs ?? TIMEOUT_MS);
      });
      const facts = await Promise.race([test.run(stage), late]);
      if (facts === NO_ANSWER) result.outcome = 'no answer';
      else result.facts = facts;
    } catch (e) {
      result.outcome = 'failed';
      result.error = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    } finally {
      clearTimeout(timer);
    }
    result.ms = Math.round(performance.now() - from);
    if (running.stage) result.stage = running.stage;
    progress.results.push(result);
    progress.running = null;
    await store.save(progress);
  }
  return progress;
}

/** The results as text, with one line for each. */
export function report(progress: Progress): string {
  const lines = progress.results.map((r) => {
    const facts = Object.entries(r.facts ?? {}).map(
      ([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`,
    );
    const where = r.stage && r.outcome !== 'ok' ? ` at "${r.stage}"` : '';
    const ms = r.ms === undefined ? '' : ` ${r.ms} ms`;
    return [`${r.id}: ${r.outcome}${where}${ms}`, r.error, facts.join(', ')].filter(Boolean).join(' | ');
  });
  if (progress.running) lines.push(`${progress.running.id}: running ${progress.running.stage ?? ''}`.trim());
  return [`Started ${progress.started}`, ...lines].join('\n');
}

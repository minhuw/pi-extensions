import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createGateway } from '../src/gateway.mjs';
import { ProbeFailure } from '../src/lmfpd.mjs';
import { createMonitor } from '../src/monitor.mjs';

const day = 86_400_000;
const hour = 3_600_000;
const id = 'vendor/team/example';
const check = { id };
const saved = { kind: 'lmfpd', id };
const busy = { ...saved, replies: 0 };
const config = { enabled: true, excluded: [], dailyLimit: 100 };
const evidence = { type: 'lmfpd', version: '0.0.1', expected: 'example', samples: [{ state: 'complete', received: 300, requested: 300 }] };
const answer = (route, text = 'PRIVATE REPLY') => ({ route, text, input: 11, output: 2 });
const cleanup = [];

afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
});

function fixture(seed) {
  const directory = mkdtempSync('/tmp/magpie-monitor-');
  const calls = [];
  const gateway = { ask: async request => { calls.push(request); return answer(request.id); } };
  const f = {
    directory, calls, gateway, at: Date.UTC(2026, 0, 1), updates: 0, checkedAt: null, version: '0.0.1',
    verdict: { status: 'consistent', detail: 'As expected.', closest: 'example' },
    banked: new Set(['example', 'example@500k']),
    open() {
      f.monitor?.close();
      f.monitor = createMonitor({ directory, gateway, lmfpd, now: () => f.at });
      return f.monitor;
    },
  };
  // Asks like the CLI: three parallel samples with one retry each.
  const lmfpd = {
    state: () => ({ version: f.version, checkedAt: f.checkedAt }),
    lookup: id => f.version && f.banked.has(id.split('/').at(-1)) ? { model: 'example' } : null,
    async update() { f.updates++; await f.update?.(); f.checkedAt = f.at; },
    async run({ id, ask, signal }) {
      if (!lmfpd.lookup(id)) throw new ProbeFailure('lmfpd has no reference for this model.');
      f.signal = signal;
      const request = () => ask({ prompt: 'PRIVATE PROMPT', reasoningEffort: 'low' });
      const replies = await Promise.all([1, 2, 3].map(() => request().catch(request).catch(error => error)));
      const samples = replies.filter(reply => !(reply instanceof Error)).length;
      if (!samples) return { status: 'error', detail: `No usable reply: ${replies[0].message}`, closest: null, samples, evidence };
      return { evidence, ...f.verdict, samples };
    },
  };
  cleanup.push(() => { f.monitor?.close(); rmSync(directory, { recursive: true, force: true }); });
  seed?.(directory);
  f.open();
  return f;
}

test('opens a v0.5.1 database with its history, usage and verdicts, but not its schedule or old evidence', async () => {
  // Written by the v0.5.1 monitor: a check, a reference round, a deep mismatch and a rejected route.
  const f = fixture(directory => {
    const db = new Database(join(directory, 'monitor.sqlite'), { create: true });
    db.exec(readFileSync(new URL('./fixtures/v0.5.1.sql', import.meta.url), 'utf8'));
    db.close();
  });
  const start = f.at;
  f.at += hour;
  const state = f.monitor.snapshot();
  expect(state.config).toEqual({ enabled: false, excluded: [], dailyLimit: 100 });
  await f.monitor.tick([id, 'new/example']);
  expect(f.calls).toHaveLength(0);
  expect(state.usage).toEqual({ calls: 14, input: 150, output: 27 });
  expect(state.history.map(({ runId, kind, status, calls }) => [runId, kind, status, calls])).toEqual([
    [4, 'check', 'error', 1], [3, 'deep', 'mismatch', 3], [2, 'reference', 'unknown', 5], [1, 'check', 'unknown', 5],
  ]);
  expect(state.results).toMatchObject([{ runId: 4, status: 'error' }, { runId: 3, kind: 'deep', status: 'mismatch', closest: 'other' }]);
  const attempt = { at: start + 2000, input: 11, output: 2, verified: true, served: 'vendor/served-1' };
  expect(f.monitor.evidence(3)).toEqual({ runId: 3, id, kind: 'deep', at: start + 2000, status: 'mismatch', source: 'Dubias',
    detail: 'Closest to other at 99.0%.', closest: 'other', samples: 3, evidence: null, attempts: [attempt, attempt, attempt] });
  for (const runId of [1, 2]) {
    expect(f.monitor.evidence(runId).evidence).toBeNull();
    expect(JSON.stringify(f.monitor.evidence(runId))).not.toMatch(/yes|key0/);
  }
  for (const missing of [0, -1, 1.5, '3', 5]) expect(f.monitor.evidence(missing)).toBeNull();

  await f.monitor.run(check);
  const monitor = f.open();
  expect(monitor.snapshot().history.map(row => row.runId)).toEqual([5, 4, 3, 2, 1]);
  expect(monitor.snapshot().results[0]).toMatchObject({ runId: 5, kind: 'lmfpd', status: 'consistent' });
  expect(monitor.evidence(5).evidence).toEqual(evidence);
  monitor.configure(config);
  // The old checks do not count as lmfpd runs.
  await f.open().tick([id, 'new/example']);
  expect(f.monitor.snapshot().history[0]).toMatchObject({ runId: 6, id: 'new/example', calls: 3 });
  expect(f.monitor.snapshot().config).toEqual(config);
});

test('persists the evidence and only safe verified route metadata outside the state poll', async () => {
  const f = fixture();
  const served = ['vendor/other-1.0', 'SECRET unsafe text', undefined];
  f.gateway.ask = async ({ id }) => ({ ...answer(id), served: served.shift(), token: 'SECRET' });
  await f.monitor.run(check);
  const monitor = f.open();
  const state = monitor.snapshot();
  expect(state.results).toEqual([{ ...saved, runId: 1, model: 'example', source: '', samples: 3, checkedAt: f.at, confidence: null, ...f.verdict }]);
  expect(JSON.stringify(state)).not.toMatch(/attempts|evidence|verified|served|SECRET|PRIVATE/);
  const run = monitor.evidence(1);
  expect(run).toMatchObject({ ...saved, at: f.at, samples: 3, evidence });
  const attempt = { at: f.at, input: 11, output: 2, verified: true };
  expect(run.attempts).toEqual([{ ...attempt, served: 'vendor/other-1.0' }, attempt, attempt]);
  expect(readFileSync(join(f.directory, 'monitor.sqlite')).toString()).not.toMatch(/SECRET|PRIVATE/);
});

test('results and history carry the confidence of lmfpd runs only', async () => {
  // Old deep runs stored a probability too, and an old run can hold text that is not JSON.
  const f = fixture(directory => {
    const db = new Database(join(directory, 'monitor.sqlite'), { create: true });
    db.exec(readFileSync(new URL('./fixtures/v0.5.1.sql', import.meta.url), 'utf8'));
    db.exec(`UPDATE actions SET evidence='{"type":"deep","probability":0.99}' WHERE seq=3; UPDATE actions SET evidence='not JSON' WHERE seq=4`);
    db.close();
  });
  const confidences = rows => rows.map(({ runId, confidence }) => [runId, confidence]);
  const old = [[4, null], [3, null], [2, null], [1, null]];
  expect(confidences(f.monitor.snapshot().history)).toEqual(old);
  expect(confidences(f.monitor.snapshot().results)).toEqual(old.slice(0, 2));
  f.at += hour;
  for (const probability of [0.9999602506907964, null]) {
    f.verdict = { ...f.verdict, evidence: { ...evidence, probability } };
    await f.monitor.run(check);
  }
  f.gateway.ask = async () => { throw new Error('offline'); };
  await f.monitor.run({ id: 'new/example' });
  const { history, results } = f.open().snapshot();
  expect(confidences(history)).toEqual([[7, null], [6, null], [5, 0.9999602506907964], ...old]);
  expect(confidences(results).slice(0, 2)).toEqual([[7, null], [6, null]]);
});

test('starts idle, requires a full valid config and isolates caller-owned data', async () => {
  const { monitor, calls } = fixture();
  const initial = monitor.snapshot();
  expect(initial.config).toEqual({ enabled: false, excluded: [], dailyLimit: 100 });
  expect(initial.usage).toEqual({ calls: 0, input: 0, output: 0 });
  for (const value of [null, {}, { enabled: true, targets: [id], dailyLimit: 100 }, { ...config, extra: true }, { ...config, enabled: 1 },
    ...[null, '10', 2.5, -1, Infinity, 10001].map(dailyLimit => ({ ...config, dailyLimit })),
    ...[id, [id, id], [42], ['bad'], ['x/'], ['a//b'], ['auto/x'], ['x/group/b'], ['x/a b'],
      ['openrouter/openrouter/auto'], ['x/auto@500k'], ['x/group@500k'], ['x/<b>']].map(excluded => ({ ...config, excluded }))]) {
    expect(() => monitor.configure(value)).toThrow();
  }
  expect(monitor.snapshot()).toEqual(initial);
  await monitor.tick([id]);
  const draft = { ...config, excluded: ['x/y'] };
  monitor.configure(draft);
  draft.excluded.push(id);
  monitor.snapshot().config.excluded.length = 0;
  expect(monitor.snapshot().config).toEqual({ ...config, excluded: ['x/y'] });
  monitor.configure({ ...config, dailyLimit: 0 });
  await monitor.tick([id]);
  expect(calls).toHaveLength(0);
});

test('rejects routes that are not concrete or have no reference before charging', async () => {
  const { monitor } = fixture();
  for (const id of ['auto/example', 'openrouter/group/example', 'example', 'vendor/unknown', undefined]) {
    await expect(monitor.run({ id })).rejects.toThrow();
  }
  expect(monitor.snapshot().usage.calls).toBe(0);
  expect(monitor.snapshot().history).toEqual([]);
});

test('schedules only the current selections once and keeps exclusions while routes disappear', async () => {
  const f = fixture();
  const added = 'new/team/example@500k';
  const excluded = 'paused/example';
  f.monitor.configure({ ...config, excluded: [excluded] });
  await f.monitor.tick([id, id, null, 'invalid', 'unknown/model', 'auto/example', 'x/group/example', excluded]);
  expect(f.calls.map(call => call.id)).toEqual([id, id, id]);
  f.at += day;
  await f.monitor.tick([]);
  await f.monitor.tick([added]);
  expect(f.calls.map(call => call.id)).toEqual([id, id, id, added, added, added]);
  expect(f.calls[0]).toEqual({ id, prompt: 'PRIVATE PROMPT', reasoningEffort: 'low', signal: f.signal });
  const monitor = f.open();
  expect(monitor.snapshot().config.excluded).toEqual([excluded]);
  await monitor.tick([added, excluded]);
  expect(monitor.snapshot().history.map(({ kind, id }) => ({ kind, id }))).toEqual([{ kind: 'lmfpd', id: added }, saved]);
});

test('starts a scheduled check only 24 hours after the last one, also after a manual run and a restart', async () => {
  const f = fixture();
  f.monitor.configure(config);
  await f.monitor.run(check);
  f.at += day - 1;
  const monitor = f.open();
  await monitor.tick([id]);
  expect(f.calls).toHaveLength(3);
  expect(monitor.snapshot().results[0].status).toBe('consistent');
  f.at++;
  await monitor.tick([id]);
  expect(f.calls).toHaveLength(6);
  // A failed check also waits a day.
  f.gateway.ask = async () => { throw new Error('offline'); };
  f.at += day;
  await monitor.tick([id]);
  f.at += hour;
  await monitor.tick([id]);
  expect(monitor.snapshot().history.map(row => row.calls)).toEqual([6, 3, 3]);
});

test('reserves six calls under the daily cap and checks the route that waited longest first', async () => {
  const f = fixture();
  const other = 'second/example';
  const selected = ['third/absent', id, other];
  f.monitor.configure({ ...config, dailyLimit: 5 });
  await f.monitor.tick(selected);
  expect(f).toMatchObject({ calls: [], updates: 0 });
  f.monitor.configure({ ...config, dailyLimit: 8 });
  await f.monitor.tick(selected);
  expect(f.calls.map(call => call.id)).toEqual([id, id, id]);
  await f.monitor.tick(selected);
  expect(f.calls).toHaveLength(3);
  f.monitor.configure({ ...config, dailyLimit: 9 });
  await f.monitor.tick(selected);
  expect(f.calls.map(call => call.id).slice(3)).toEqual([other, other, other]);
  expect(f.monitor.snapshot().usage).toEqual({ calls: 6, input: 66, output: 12 });
  f.at += day;
  expect(f.monitor.snapshot().usage).toEqual({ calls: 0, input: 0, output: 0 });
  f.monitor.configure({ ...config, dailyLimit: 6 });
  await f.monitor.tick(selected);
  expect(f.calls).toHaveLength(9);
  expect(f.calls.at(-1).id).toBe(id);
  // Manual checks count, but the cap never stops them.
  await f.monitor.run(check);
  await f.monitor.run(check);
  expect(f.monitor.snapshot().usage.calls).toBe(9);
});

test('updates lmfpd before a run once the last successful check is over an hour old', async () => {
  const f = fixture();
  await f.monitor.run(check);
  expect(f.updates).toBe(1);
  f.at += hour - 1;
  await f.monitor.run(check);
  expect(f.updates).toBe(1);
  f.at++;
  await f.monitor.run(check);
  expect(f.updates).toBe(2);
  f.monitor.configure({ ...config, excluded: [id] });
  f.at += day;
  await f.monitor.tick([id]);
  expect(f.updates).toBe(2);
  // A waiting route gets its first check once a release adds the reference.
  await f.monitor.tick(['x/new']);
  expect(f.updates).toBe(3);
  await f.monitor.tick(['x/new']);
  expect(f.updates).toBe(3);
  f.at += hour;
  let during;
  f.update = async () => { during = f.monitor.snapshot().busy; f.banked.add('new'); };
  await f.monitor.tick(['x/new']);
  expect(during).toEqual({ kind: 'refresh' }); // Not a check of a route that may still lack a reference.
  expect(f.monitor.snapshot().history[0]).toMatchObject({ id: 'x/new', status: 'consistent' });
  // A registry failure leaves the previous install in use.
  f.at += hour;
  f.update = async () => { throw new Error('PRIVATE REGISTRY ERROR'); };
  await f.monitor.run(check);
  expect(f.updates).toBe(5);
  expect(f.monitor.snapshot().history[0].status).toBe('consistent');
  f.update = async () => { f.banked.clear(); };
  await f.monitor.run(check);
  expect(f.monitor.snapshot().history[0]).toMatchObject({ status: 'error', calls: 0, detail: 'lmfpd has no reference for this model.' });
});

test('without an install, scheduled checks make no calls and manual checks are rejected', async () => {
  const f = fixture();
  f.version = null;
  f.update = async () => { throw new Error('offline'); };
  f.monitor.configure(config);
  await f.monitor.tick([id]);
  await expect(f.monitor.run(check)).rejects.toThrow('Invalid monitoring action');
  expect(f.monitor.snapshot()).toMatchObject({ busy: null, history: [], usage: { calls: 0 } });
});

for (const [name, change] of [
  ['a disabled schedule', { enabled: false }], ['an exclusion', { excluded: [id, 'queued/example'] }], ['a reduced cap', { dailyLimit: 1 }],
]) {
  test(`${name} stops the remaining calls and queued routes of a scheduled check, never a manual one`, async () => {
    const { monitor, gateway } = fixture();
    monitor.configure(config);
    gateway.ask = async () => {
      monitor.configure({ ...config, ...change });
      throw new Error('timeout');
    };
    await monitor.tick([id, 'queued/example']);
    expect(monitor.snapshot().history).toMatchObject([{ id, calls: 1, status: 'error', detail: expect.stringContaining('Monitoring stopped') }]);
    await monitor.run(check);
    expect(monitor.snapshot().history[0]).toMatchObject({ id, calls: 6, detail: 'No usable reply: Gateway request failed.' });
  });
}

for (const first of ['manual', 'tick']) {
  test(`takes the runner synchronously when ${first} starts first`, async () => {
    const f = fixture();
    const { monitor, gateway } = f;
    monitor.configure(config);
    const install = Promise.withResolvers(), gate = Promise.withResolvers();
    f.update = () => install.promise;
    gateway.ask = async ({ id }) => { await gate.promise; return answer(id); };
    const running = first === 'manual' ? monitor.run(check) : monitor.tick([id]);
    expect(monitor.snapshot().busy).toEqual(first === 'manual' ? busy : { kind: 'refresh' });
    expect(monitor.snapshot().history).toEqual([]);
    install.resolve();
    await Bun.sleep(1);
    expect(monitor.snapshot().busy).toEqual(busy);
    expect(monitor.snapshot().history).toEqual([]);
    expect(monitor.evidence(1)).toBeNull();
    await monitor.tick([id]);
    await expect(monitor.run(check)).rejects.toThrow(/busy/);
    expect(monitor.snapshot().usage.calls).toBe(3);
    gate.resolve();
    await running;
    expect(monitor.snapshot().busy).toBeNull();
    expect(monitor.snapshot().history).toHaveLength(1);
    expect(monitor.snapshot().usage.calls).toBe(3);
  });
}

test('a running check counts the accepted replies, not the rejected ones', async () => {
  const { monitor, gateway } = fixture();
  const gates = [], seen = [];
  gateway.ask = ({ id }) => new Promise((resolve, reject) => gates.push({ accept: () => resolve(answer(id)), reject: () => reject(new Error('timeout')) }));
  const running = monitor.run(check);
  await Bun.sleep(1);
  for (const settle of ['accept', 'reject', 'accept', 'accept']) {
    gates.shift()[settle]();
    await Bun.sleep(1);
    seen.push(monitor.snapshot().busy?.replies);
  }
  await running;
  expect(seen).toEqual([1, 1, 2, undefined]);
});

test('closing during a run aborts it, records its usage and then releases the database', async () => {
  const f = fixture();
  const sent = Promise.withResolvers();
  f.gateway.ask = ({ signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')));
    sent.resolve();
  });
  const running = f.monitor.run(check);
  await sent.promise;
  expect(f.signal.aborted).toBe(false);
  f.monitor.close();
  expect(f.signal.aborted).toBe(true);
  await expect(f.monitor.run(check)).rejects.toThrow('closed');
  await running;
  expect(() => f.monitor.snapshot()).toThrow();
  const { history, usage } = f.open().snapshot();
  expect(history).toMatchObject([{ status: 'error', calls: 3 }]);
  expect(usage.calls).toBe(3);
});

test('keeps the billed usage of rejected replies and a safe reason, per call across UTC midnight', async () => {
  const f = fixture();
  const attempt = { model: id, done: true, status: 200 };
  let finish = 'length';
  f.gateway.ask = createGateway({ baseURL: '127.0.0.1:3425', selectedIds: async () => new Set([id]), fetchImpl: async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith('/accounts')) {
      return Response.json({ data: [{ provider: 'vendor', on: true, models: [{ id, owned_by: 'vendor' }] }] });
    }
    if (init.method === 'POST') {
      return Response.json({ choices: [{ finish_reason: finish, message: { content: finish === 'length' ? '' : '7, 9' } }],
        usage: { prompt_tokens: 3010, completion_tokens: 2 } });
    }
    const tries = finish === 'stop' ? [{ ...attempt, status: 429, fail: 'SECRET' }, attempt] : [attempt];
    return Response.json({ session: searchParams.get('session'), route: { ...attempt, asked: id, tries } });
  } }).ask;
  f.at += day - 1;
  await f.monitor.run(check);
  f.at++;
  finish = 'SECRET';
  await f.monitor.run(check);
  finish = 'stop';
  await f.monitor.run(check);
  f.gateway.ask = async () => ({ ...answer('fallback/example'), served: 'fallback/example' });
  await f.monitor.run(check);
  f.gateway.ask = async ({ id }) => ({ ...answer(id), input: 1.5 });
  await f.monitor.run(check);
  f.gateway.ask = async () => { throw Object.assign(new Error('SECRET BODY'), { reason: 'length', usage: { input: 100, output: 50 } }); };
  await f.monitor.run(check);
  const monitor = f.open();
  const { history, usage, results } = monitor.snapshot();
  expect(history.map(({ detail, calls, input, output }) => [detail.replace('No usable reply: ', ''), calls, input, output])).toEqual([
    ['Gateway request failed.', 6, 0, 0], ['Invalid token counts.', 6, 0, 0], ['Unverified gateway reply.', 6, 66, 12],
    ['Gateway route could not be verified.', 6, 18060, 12], ['Incomplete or invalid gateway reply.', 6, 18060, 12],
    ['Reply truncated at the output token limit.', 6, 18060, 12],
  ]);
  expect(usage).toEqual({ calls: 30, input: 36186, output: 36 });
  expect(results).toMatchObject([{ status: 'error', samples: 0 }]);
  expect(monitor.evidence(4).attempts).toEqual(Array(6).fill({ at: f.at, input: 11, output: 2 }));
  const file = join(f.directory, 'monitor.sqlite');
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readFileSync(file).toString()).not.toMatch(/SECRET|PRIVATE/);
});

test('an unexpected failure rejects the run, keeps an interrupted record and frees the runner', async () => {
  const f = fixture();
  f.verdict = { get status() { throw new Error('SECRET'); } };
  await expect(f.monitor.run(check)).rejects.toThrow('SECRET');
  f.verdict = { status: 'unknown', detail: 'Weak.', closest: null };
  await f.monitor.run(check);
  expect(f.monitor.snapshot().history).toMatchObject([
    { status: 'unknown', calls: 3 }, { status: 'error', detail: 'Interrupted before completion.', calls: 3 },
  ]);
  expect(f.monitor.evidence(1).evidence).toBeNull();
});

test('a result goes stale only after a missed daily check', async () => {
  const f = fixture();
  await f.monitor.run(check);
  for (const [elapsed, status] of [[day, 'consistent'], [day - 1, 'consistent'], [1, 'stale']]) {
    f.at += elapsed;
    expect(f.monitor.snapshot().results[0].status).toBe(status);
  }
  expect(f.monitor.snapshot().history[0].status).toBe('consistent');
});

test('a fresh mismatch stays visible until a decisive retest or 48 hours', async () => {
  const f = fixture();
  const visible = () => f.monitor.snapshot().results.map(({ runId, status }) => [runId, status]);
  const run = async status => { f.verdict = { status, detail: status, closest: 'other' }; await f.monitor.run(check); };
  await run('mismatch');
  f.at += hour;
  for (const status of ['unknown', 'suspicious', 'error']) await run(status);
  expect(f.monitor.snapshot().history[0].status).toBe('error');
  expect(visible()).toEqual([[1, 'mismatch']]);
  f.at += 2 * day - hour - 1;
  expect(visible()).toEqual([[1, 'mismatch']]);
  f.at++;
  expect(visible()).toEqual([[4, 'error']]);
  await run('mismatch');
  await run('consistent');
  expect(visible()).toEqual([[6, 'consistent']]);
  f.at += 2 * day;
  expect(visible()).toEqual([[6, 'stale']]);
});

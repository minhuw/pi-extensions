import { expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { startHost } from '../index.mjs';
import * as client from '../src/gateway.mjs';
import * as engine from '../src/lmfpd.mjs';
import { port } from '../src/server.mjs';
import { detect, install, replies } from './fixtures/lmfpd.mjs';

const loopback = { hostname: '127.0.0.1', port: 0 };
const id = 'local/anthropic/claude-opus-5-5';
const unknown = 'local/anthropic/claude-opus-5-5-preview';
const run = { id, kind: 'lmfpd' };
const real = process.env.MAGPIE_VERIFY_TEST_LMFPD;

// Exercises the real host, relay, gateway client and database against a mock gateway.
async function fixture(exec) {
  const attempt = { model: id, done: true, status: 200 };
  const f = { chats: [], routeReads: 0, offline: false, selected: new Set([id, unknown]),
    route: { ...attempt, asked: id, served: 'claude-opus-5.5', tries: [attempt] }, attempt };
  const sessions = new Set();
  const gateway = Bun.serve({
    ...loopback,
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      if (pathname === '/v1/magpie/accounts') {
        const models = [id, unknown].map(id => ({ id, owned_by: 'local' }));
        return Response.json({ data: [{ provider: 'local', on: true, models }] });
      }
      if (pathname === '/v1/chat/completions') {
        const content = replies[f.chats.length % replies.length];
        f.chats.push(await request.json());
        sessions.add(request.headers.get('X-Session-Id'));
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }],
          usage: { prompt_tokens: 211, completion_tokens: 1400 } });
      }
      const session = searchParams.get('session');
      if (pathname === '/v1/magpie/route' && sessions.has(session)) {
        f.routeReads++;
        return Response.json({ session, route: f.route });
      }
      return new Response(null, { status: 404 });
    },
  });
  const root = mkdtempSync('/tmp/magpie-verify-integration-');
  f.file = name => join(root, 'model-verify-data', name);
  // Neither the Magpie CLI nor the npm registry is available here.
  const { createGateway } = client;
  const { createLmfpd } = engine;
  const spies = [
    spyOn(client, 'createGateway').mockImplementation(options => createGateway({
      ...options,
      async selectedIds() {
        if (f.offline) throw new Error('Selection unavailable');
        return new Set(f.selected);
      },
    })),
    spyOn(engine, 'createLmfpd').mockImplementation(options => createLmfpd({ ...options, exec })),
  ];
  let stop;
  f.open = async () => {
    stop?.();
    let dashboard, start;
    stop = startHost(root, {
      read: () => gateway.url.origin,
      bind(fetch) { dashboard = Bun.serve({ ...loopback, fetch }); return dashboard; },
      delay(fn) { start = fn; return { unref() {} }; },
    });
    await start();
    // Keep the dashboard's expected Host while binding only ephemeral ports.
    const headers = { host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' };
    const send = (path, options) => fetch(new URL(path, dashboard.url), { headers, proxy: false, redirect: 'error', ...options });
    const page = await (await send('/')).text();
    headers['X-Verify-Page'] = page.match(/\b[a-f0-9]{64}\b/)[0];
    const state = async () => (await send('/api/state')).json();
    const post = (path, value) => send(`/api/${path}`, { method: 'POST', body: JSON.stringify(value) });
    async function until(done) {
      for (let i = 0; i < 2000; i++) {
        const snapshot = await state();
        if (done(snapshot)) return snapshot;
        await Bun.sleep(10);
      }
      throw new Error('The dashboard did not get there');
    }
    return {
      state, post, until,
      async evidence(runId) {
        const response = await send(`/api/evidence?run=${runId}`);
        expect(response.status).toBe(200);
        return response.json();
      },
      async run() {
        await until(snapshot => snapshot.engine.checkedAt);
        expect((await post('run', { id })).status).toBe(202);
        return until(snapshot => !snapshot.busy);
      },
    };
  };
  f.close = () => {
    for (const spy of spies) spy.mockRestore();
    stop?.();
    gateway.stop(true);
    rmSync(root, { recursive: true, force: true });
  };
  return f;
}

test('dashboard works during the first install, restores saved evidence and rejects a gateway fallback', async () => {
  const registry = Promise.withResolvers();
  const f = await fixture(async (args, options) => {
    if (args[0] !== 'add') return detect(args, options);
    await registry.promise;
    return install(options.cwd);
  });
  try {
    const setup = await f.open();
    expect(await setup.state()).toMatchObject({
      config: { enabled: false, excluded: [], dailyLimit: 100 }, engine: { version: null, checkedAt: null, error: null },
      catalog: [{ id, reference: null }, { id: unknown, reference: null }],
    });
    expect((await setup.post('run', { id })).status).toBe(400);
    registry.resolve();
    const ready = await setup.until(snapshot => snapshot.engine.version);
    expect(ready.catalog.map(row => row.reference?.model)).toEqual(['claude-opus-5.5', undefined]);
    const schedule = { enabled: true, excluded: [id], dailyLimit: 25 };
    expect((await setup.post('config', schedule)).status).toBe(200);

    const first = await f.open();
    // The schedule may first update lmfpd for the due route that has no reference.
    const idle = await first.until(snapshot => snapshot.busy?.kind !== 'refresh');
    expect(idle).toMatchObject({ config: schedule, busy: null, results: [] });
    const fresh = await first.run();
    expect(f.chats).toHaveLength(3); // The only route with a reference is excluded from the schedule.
    for (const chat of f.chats) {
      expect(chat).toEqual({ model: id, messages: [{ role: 'user', content: 'PRIVATE PROMPT' }], reasoning_effort: 'low', stream: false });
    }
    expect(fresh.results[0]).toMatchObject({ ...run, status: 'consistent', closest: 'claude-opus-5.5', samples: 3 });
    const { runId, checkedAt, detail } = fresh.results[0];
    expect(fresh.history[0]).toMatchObject({ runId, calls: 3, input: 633, output: 4200 });
    for (const row of [fresh.results[0], fresh.history[0]]) {
      expect(row).not.toHaveProperty('attempts');
      expect(row).not.toHaveProperty('evidence');
    }
    const report = await first.evidence(runId);
    expect(report).toMatchObject({ ...run, runId, at: checkedAt, detail, status: 'consistent', samples: 3 });
    expect(report.attempts).toEqual(Array(3).fill({ at: expect.any(Number), input: 211, output: 1400, verified: true, served: f.route.served }));
    for (const row of [fresh.results[0], fresh.history[0]]) expect(row.confidence).toBe(report.evidence.probability);
    expect(report.evidence).toMatchObject({ type: 'lmfpd', version: '0.0.1', expected: 'claude-opus-5.5', effort: 'low', decision: 'scored' });
    const summary = await Bun.file(f.file('summary.json')).json();
    expect(summary.results).toEqual([{ ...run, model: 'claude-opus-5-5', checkedAt, status: 'consistent', samples: 3 }]);

    const reopened = await f.open();
    expect((await reopened.state()).results).toEqual(fresh.results);
    expect(await reopened.evidence(runId)).toEqual(report);
    f.route.tries.unshift({ ...f.attempt, status: 429 });
    const rejected = await reopened.run();
    expect(rejected.results[0]).toMatchObject({ ...run, status: 'error', samples: 0 });
    expect(rejected.history[0]).toMatchObject({ calls: 6, status: 'error', detail: 'No usable reply: Gateway route could not be verified.' });
    const failed = await reopened.evidence(rejected.history[0].runId);
    expect(failed.attempts).toEqual(Array(6).fill({ at: expect.any(Number), input: 211, output: 1400 }));
    expect(await reopened.evidence(rejected.history[1].runId)).toEqual(report);

    f.selected.clear(); // Both models are still in the enabled account's inventory.
    expect((await reopened.post('run', { id })).status).toBe(400);
    expect(await reopened.state()).toMatchObject({ catalog: [], config: schedule, history: rejected.history });
    f.selected.add(id);
    f.offline = true;
    expect((await reopened.post('run', { id })).status).toBe(503);
    const disabled = { ...schedule, enabled: false };
    expect((await reopened.post('config', disabled)).status).toBe(200);
    const restored = await f.open();
    expect(await restored.state()).toMatchObject({ catalog: [], config: disabled, history: rejected.history });
    expect(await restored.evidence(runId)).toEqual(report);
    expect(f.chats).toHaveLength(9);
    expect(f.routeReads).toBe(9);
    expect(readFileSync(f.file('monitor.sqlite')).toString()).not.toContain('PRIVATE');
  } finally {
    f.close();
  }
}, 10_000);

test.skipIf(!real)('the real lmfpd CLI identifies real Opus replies through the relay', async () => {
  const f = await fixture(async (args, options) => {
    if (args[0] !== 'add') return engine.runBun(args, options);
    mkdirSync(options.cwd, { recursive: true });
    const modules = join(options.cwd, 'node_modules');
    if (!existsSync(modules)) symlinkSync(join(real, 'node_modules'), modules);
    return { code: 0, stdout: '', stderr: '' };
  });
  try {
    const dashboard = await f.open();
    const { results: [result], history: [entry], engine: installed } = await dashboard.run();
    expect(result).toMatchObject({ ...run, status: 'consistent', closest: 'claude-opus-5.5', samples: 3 });
    expect(entry).toMatchObject({ calls: 3, input: 633, output: 4200 });
    const { evidence } = await dashboard.evidence(result.runId);
    expect(evidence).toMatchObject({
      type: 'lmfpd', version: installed.version, bank: { builtAt: installed.builtAt, models: installed.models },
      expected: 'claude-opus-5.5', decision: 'scored', label: 'Calibrated ranking',
    });
    expect(evidence.probability).toBeGreaterThanOrEqual(0.95);
    expect(evidence.ranking.map(row => row.rank)).toEqual([1, 2, 3, 4, 5]);
    expect(evidence.samples).toHaveLength(3);
    for (const { state, received, requested } of evidence.samples) {
      expect(['complete', 'truncated']).toContain(state);
      expect(received).toBeGreaterThan(0.55 * requested);
    }
    const saved = readFileSync(f.file('monitor.sqlite')).toString();
    for (const text of [...replies, ...f.chats.map(chat => chat.messages[0].content)]) expect(saved).not.toContain(text.slice(0, 60));

    // One rejected route is retried by the CLI. A persistent fallback leaves nothing to score.
    f.route.tries.unshift({ ...f.attempt, status: 429 });
    const rejected = await dashboard.run();
    expect(rejected.history[0]).toMatchObject({ calls: 6, status: 'error', detail: 'No usable reply: Gateway route could not be verified.' });
  } finally {
    f.close();
  }
}, 60_000);

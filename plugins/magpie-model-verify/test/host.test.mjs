import { expect, test } from 'bun:test';
import { runInNewContext } from 'node:vm';
import plugin, { gatewayURL, startHost } from '../index.mjs';
import { bodyLimit, createService, port } from '../src/server.mjs';
import metadata from '../package.json' with { type: 'json' };

const root = '/config/magpie';
const host = `127.0.0.1:${port}`;
const id = 'provider/org/model';
const trusted = 'openrouter/org/model';
const job = { id };
const saved = { id, kind: 'lmfpd', runId: 7, samples: 3, status: 'unknown', detail: 'Private detail' };
const report = { ...saved, at: 10, source: '', closest: null,
  attempts: [{ at: 9, input: 3, output: 1 }], evidence: { type: 'lmfpd', samples: [] } };
const reference = { model: 'model', name: 'Model', sources: { 'openrouter/test': 36 }, effort: 'low' };
const engine = { version: '0.0.1', builtAt: '2026-12-22', models: 89, checkedAt: 4, error: null };
const config = { enabled: true, excluded: [id], dailyLimit: 100 };

function request(path, { method = 'GET', headers = {}, body } = {}) {
  return new Request(`http://${host}${path}`, { headers: { host, ...headers }, method, body });
}

async function fixture(template = '<script>const key = "__VERIFY_PAGE_TOKEN__"</script>') {
  const state = {
    config: { enabled: false, excluded: [], dailyLimit: 100 }, busy: null, history: [],
    results: [{ ...saved, model: 'model', checkedAt: report.at }],
    usage: { calls: 0, input: 0, output: 0 },
  };
  const f = {
    state, now: 0, owns: true, lists: 0, ticks: [], updates: 0, engine, jobs: [], calls: [], reads: [],
    ids: [id, trusted, 'other/no-data', 'auto/model', 'openrouter/auto', 'group/custom'],
    async waitForCatalog() {},
  };
  const service = createService({
    directory: root, now: () => f.now, owns: () => f.owns,
    html: template,
    writeSummary(summary) { f.summary = summary; },
    gateway: {
      async catalog() {
        f.lists++;
        const selected = f.ids;
        await f.waitForCatalog();
        if (f.offline) throw new Error('Private upstream error');
        return selected.map(id => ({ id, name: id.toUpperCase(), extra: 'Private data' }));
      },
      async ask(req) { f.calls.push(req); },
    },
    lmfpd: {
      state: () => f.engine,
      lookup: id => id.endsWith('/model') ? reference : null,
      async update() {
        f.updates++;
        await f.installing;
        f.engine = { ...engine, error: f.badUpdate ? 'lmfpd could not be updated: offline' : null };
        if (f.badUpdate) throw new Error('Private update details');
      },
    },
    createMonitor({ gateway }) {
      f.ask = gateway.ask;
      return {
        snapshot: () => state,
        evidence(runId) { f.reads.push(runId); return runId === report.runId ? report : null; },
        async tick(ids) { f.ticks.push(ids); if (f.badTick) throw new Error('Private report'); },
        configure(value) { state.config = value; },
        async run(value) {
          state.busy = value;
          f.jobs.push(value);
          try { await f.work; } finally { state.busy = null; }
        },
        close() {},
      };
    },
  });
  const send = (path, options) => service.handle(request(path, options));
  const page = await send('/', { headers: { origin: 'null' } });
  const html = await page.text();
  const token = html.match(/(?:const key = |['"]X-Verify-Page['"]:\s*)['"]([a-f0-9]{64})['"]/)[1];
  const auth = { origin: 'null', 'X-Verify-Page': token };
  return Object.assign(f, {
    service, send, page, html, auth,
    get: async () => (await send('/api/state', { headers: auth })).json(),
    post: (name, value, headers) => send(`/api/${name}`, {
      method: 'POST', headers: { ...auth, 'content-type': 'application/json', ...headers },
      body: typeof value === 'string' ? value : JSON.stringify(value),
    }),
  });
}

test('manifest loads the Bun module and declares the fixed sidebar service', async () => {
  expect(plugin.id).toBe(metadata.name);
  expect(await plugin.server({})).toEqual({});
  expect(metadata.main).toBe('./index.mjs');
  expect(metadata.magpie.page.service).toEqual({ port: 46783 });
  const launch = await Bun.file(new URL('../' + metadata.magpie.page.file, import.meta.url)).text();
  expect(launch.match(/<script[^>]*>/g)).toEqual([
    '<script src="_magpie/bridge.js" defer>', '<script src="launch.js" defer>',
  ]);
  expect(launch).not.toContain('127.0.0.1');
});

const launcher = await Bun.file(new URL('../web/launch.js', import.meta.url)).text();
const pageRoot = '/_magpie/plugin/0123456789abcdef0123456789abcdef/';
function launch(origin, magpie) {
  const ui = { retry: { hidden: true }, status: {}, visits: [] };
  ui.done = runInNewContext(launcher, {
    window: { magpie }, document: { getElementById: id => ui[id] }, URL,
    location: { href: `${origin}${pageRoot}launch.html?_o=${encodeURIComponent(origin)}`,
      replace: url => ui.visits.push(url), reload: () => { ui.reloaded = true; } },
    setTimeout: fn => { ui.timeout = fn; }, clearTimeout: () => { ui.timeout = null; },
  });
  return ui;
}

test('classic launcher waits for the bridge and stays under the web proxy token', async () => {
  const origin = 'https://magpie.example:3443';
  const address = `${origin}${pageRoot}_magpie/service/`;
  const bridge = { service: '' };
  bridge.ready = Promise.resolve().then(() => { bridge.service = address; });
  const ui = launch(origin, bridge);
  expect(ui.visits).toEqual([]);
  await ui.done;
  expect(ui.visits).toEqual([address]);
  const old = launch(origin, { service: '_magpie/service/' });
  await old.done;
  expect(old.visits).toEqual([address]);
});

test('only known desktop windows use loopback when the host supplies no proxy', async () => {
  for (const origin of ['wails://localhost', 'http://wails.localhost']) {
    for (const bridge of [{ ready: Promise.resolve(), service: '' }, {}]) {
      const ui = launch(origin, bridge);
      await ui.done;
      expect(ui.visits).toEqual([`http://${host}/`]);
    }
  }
  for (const origin of ['https://magpie.example', 'http://localhost:3437', 'http://wails.localhost.example']) {
    for (const bridge of [undefined, { service: '' }, { service: `http://${host}/` }, { service: '/api/' }]) {
      const ui = launch(origin, bridge);
      await ui.done;
      expect(ui.visits).toEqual([]);
      expect(ui.status.textContent).toContain('service address');
      expect(ui.retry.hidden).toBe(false);
      ui.retry.onclick();
      expect(ui.reloaded).toBe(true);
    }
  }
});

test('a rejected or late bridge shows recovery instructions without a late navigation', async () => {
  const failed = launch('https://magpie.example', { ready: Promise.reject(new Error('private')) });
  await failed.done;
  expect(failed.status.textContent).toContain('page bridge');
  expect(failed.visits).toEqual([]);
  let resolve;
  const late = launch('wails://localhost', { ready: new Promise(done => { resolve = done; }) });
  late.timeout();
  resolve();
  await late.done;
  expect(late.status.textContent).toContain('did not open');
  expect(late.visits).toEqual([]);
});

test('dashboard and API work through the tokenized Magpie service path on a real HTTP listener', async () => {
  const f = await fixture(await Bun.file(new URL('../web/index.html', import.meta.url)).text());
  await f.service.tick();
  const prefix = pageRoot + '_magpie/service/';
  // Mirror the request boundary of v0.1.6651 internal/gui/pageservice.go.
  const proxy = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const { pathname, search } = new URL(req.url);
    const headers = new Headers(req.headers);
    if (!pathname.startsWith(prefix) || ![null, 'null'].includes(headers.get('origin'))) {
      return new Response(null, { status: 403 });
    }
    headers.set('host', host);
    headers.delete('cookie');
    return f.service.handle(new Request(`http://${host}/${pathname.slice(prefix.length)}${search}`, {
      method: req.method, headers, body: req.method === 'POST' ? await req.arrayBuffer() : undefined,
    }));
  } });
  try {
    const root = new URL(prefix, proxy.url);
    const page = await fetch(root, { proxy: false });
    const html = await page.text();
    const nonce = html.match(/<script nonce="([^"]+)" type="module">/)[1];
    expect(page.headers.get('content-security-policy')).toContain(`script-src 'nonce-${nonce}'`);
    expect(html).not.toContain('__VERIFY_PAGE_TOKEN__');
    // Magpie serves the bridge one level up. Without Magpie it is a 404 and must not reveal the page.
    expect(html.match(/<script[^>]*>/g)).toEqual([`<script nonce="${nonce}" src="../bridge.js">`, `<script nonce="${nonce}" type="module">`]);
    const bridge = await f.send('/bridge.js');
    expect(bridge.status).toBe(404);
    expect(await bridge.json()).toEqual({ error: 'Not found.' });
    // Route names and lmfpd's words come from others. The page only ever sets them as text.
    expect(html).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|createContextualFragment/);
    for (const [name, method] of [['state', 'GET'], ['evidence', 'GET'], ['refresh', 'POST']]) {
      expect(html).toContain(`./api/${name}`);
      const url = new URL(`./api/${name}`, root);
      if (name === 'evidence') url.searchParams.set('run', report.runId);
      const preflight = await fetch(url, { proxy: false, method: 'OPTIONS', headers: {
        Origin: 'null', 'Access-Control-Request-Method': method, 'Access-Control-Request-Headers': 'x-verify-page,content-type',
      } });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin')).toBe('null');
      const response = await fetch(url, { proxy: false, method, headers: { ...f.auth, 'Content-Type': 'application/json' },
        body: method === 'POST' ? '{}' : undefined });
      expect(response.status).toBe(200);
      expect(response.headers.get('access-control-allow-origin')).toBe('null');
      const data = await response.json();
      if (name === 'state') expect(data.catalog[0].id).toBe(id);
      else if (name === 'evidence') expect(data).toEqual(report);
      else expect(data).toEqual({ ok: true });
    }
    expect(f.updates).toBe(1);
    expect(f.jobs).toEqual([]);
  } finally {
    proxy.stop(true);
    f.service.close();
  }
});

test('gateway discovery requires the correct parent and keeps access on the local machine', () => {
  const discover = (addr, pid = 1) => gatewayURL({ addr, pid }, 1);
  for (const addr of ['[::]:3425', '0.0.0.0:3425', ':3425', '127.0.0.1:3425', 'localhost:3425']) {
    expect(discover(addr)).toBe('http://127.0.0.1:3425');
  }
  expect(discover('[::1]:4455')).toBe('http://[::1]:4455');
  expect(discover('[::]:3425', 12)).toBeNull();
  expect(gatewayURL({ addr: '[::]:3425', pid: 1, host: 'some-other-pod.invalid' }, 1)).toBeNull();
  for (const addr of [null, 'remote:555', '127.0.0.1:65536', '127.0.0.1:0', host, '[::]:1@evil.test']) {
    expect(discover(addr)).toBeNull();
  }
});

test('deferred startup waits for the gateway and the retiring owner before touching state', async () => {
  let owner, timer, loads = 0, binds = 0, ticks = 0, stopped = false, closed = false;
  startHost(root, {
    delay(fn, ms) { timer = { fn, ms, unref() {} }; return timer; },
    read: () => owner,
    bind() {
      if (++binds === 1) throw Object.assign(new Error(), { code: 'EADDRINUSE' });
      return { unref() {}, stop() { stopped = true; } };
    },
    async load(directory, address) {
      expect(directory).toBe(root);
      expect(address).toBe(owner);
      loads++;
      return { async tick() { ticks++; }, close() { closed = true; } };
    },
  });
  expect(timer.ms).toBe(0);
  await timer.fn();
  expect(binds).toBe(0);
  owner = 'http://127.0.0.1:3425';
  await timer.fn();
  expect(loads).toBe(0);
  await timer.fn();
  expect(loads).toBe(1);
  expect(ticks).toBe(1);
  expect(timer.ms).toBe(60_000);
  await timer.fn();
  expect(ticks).toBe(2);
  owner = null;
  await timer.fn();
  expect(stopped && closed).toBe(true);
  expect(ticks).toBe(2);
  owner = 'http://127.0.0.1:4123';
  await timer.fn();
  expect(loads).toBe(2);
  expect(ticks).toBe(3);
});

test('sandbox preflight is restricted to API routes, never the HTML with the bearer token', async () => {
  const f = await fixture();
  expect(f.page.headers.get('access-control-allow-origin')).toBeNull();
  expect(f.page.headers.get('cache-control')).toBe('no-store');
  const nonce = f.html.match(/nonce="([^"]+)"/)[1];
  const policy = f.page.headers.get('content-security-policy');
  expect(policy).toContain(`script-src 'nonce-${nonce}'`);
  expect(policy).toContain("connect-src 'self'");
  expect(policy).toContain("frame-ancestors 'self' wails://localhost");
  expect(f.html).not.toContain('__VERIFY_PAGE_TOKEN__');
  expect((await f.send('/index.html')).headers.get('access-control-allow-origin')).toBeNull();
  const preflight = method => ({ method: 'OPTIONS', headers: { origin: 'null', 'Access-Control-Request-Method': method } });
  for (const [path, method] of [['/api/run', 'POST'], ['/api/state', 'GET']]) {
    const res = await f.send(path, preflight(method));
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('null');
    expect(res.headers.get('access-control-allow-methods')).toBe(method);
    expect(res.headers.get('access-control-allow-headers')).toContain('X-Verify-Page');
  }
  expect((await f.send('/', preflight('GET'))).headers.get('access-control-allow-origin')).toBeNull();
  expect((await f.send('/api/state', { headers: f.auth })).headers.get('access-control-allow-origin')).toBe('null');
  expect((await f.send('/api/summary', { headers: f.auth })).status).toBe(404);
  expect((await f.send('/summary.json', { headers: f.auth })).status).toBe(404);
});

test('untrusted origins, stale tokens and bad hosts never start work', async () => {
  const f = await fixture();
  const next = await fixture();
  expect((await f.send('/api/state')).status).toBe(403);
  for (const headers of [
    { 'X-Verify-Page': '' }, { 'X-Verify-Page': 'ø'.repeat(64) }, next.auth,
    { origin: 'https://attacker.invalid' }, { host: 'evil.invalid' },
  ]) expect((await f.post('run', job, headers)).status).toBe(403);
  expect((await f.send('/', { headers: { host: 'evil.invalid' } })).status).toBe(403);
  expect((await f.send('/api/run', { headers: f.auth })).status).toBe(405);
  expect((await f.post('run', job, { 'content-type': 'text/plain' })).status).toBe(415);
  expect((await f.post('run', '{')).status).toBe(400);
  expect((await f.post('run', ' '.repeat(bodyLimit + 1))).status).toBe(413);
  expect(f.lists).toBe(0);
  expect(f.jobs).toEqual([]);
});

test('evidence authenticates before validating the run and reads only that saved check', async () => {
  const f = await fixture();
  const get = (query, headers = f.auth) => f.send(`/api/evidence${query}`, { headers });
  const valid = `?run=${report.runId}`;
  for (const headers of [
    {}, (await fixture()).auth, { ...f.auth, origin: 'https://attacker.invalid' }, { ...f.auth, host: 'evil.invalid' },
  ]) expect((await get(valid, headers)).status).toBe(403);
  expect((await get('?run=bad', {})).status).toBe(403);
  expect((await f.post(`evidence${valid}`, {})).status).toBe(405);
  for (const query of [
    '', '?id=7', '?run=', '?run=0', '?run=-1', '?run=01', '?run=1.5', '?run=1e2', '?run=0x7',
    '?run=%2B7', '?run=+7', '?run=7%0A', '?run=7x', '?run=7&run=8', '?run=9007199254740992',
  ]) expect((await get(query)).status).toBe(400);
  expect(f.reads).toEqual([]);
  expect((await get('?run=8')).status).toBe(404);
  const response = await get(valid);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('access-control-allow-origin')).toBe('null');
  expect(await response.json()).toEqual(report);
  expect(f.reads).toEqual([8, report.runId]);
  expect(f).toMatchObject({ lists: 0, ticks: [], updates: 0, jobs: [], calls: [] });
  expect(f.summary).toBeUndefined();
});

test('startup discovery delays state but leaves evidence readable, and handoff prevents mutation', async () => {
  const f = await fixture();
  let resolve;
  const gate = new Promise(done => { resolve = done; });
  f.waitForCatalog = () => gate;
  const startup = f.service.tick();
  const first = f.get();
  const change = f.post('config', config);
  const response = await f.send(`/api/evidence?run=${report.runId}`, { headers: f.auth });
  expect(await response.json()).toEqual(report);
  await Bun.sleep(1);
  expect(f.lists).toBe(1);
  f.owns = false;
  resolve();
  await startup;
  expect((await first).catalog[0].id).toBe(id);
  expect((await change).status).toBe(503);
  expect((await f.get()).config.enabled).toBe(false);
});

test('GET returns the references and engine state, and the private export omits history, config and details', async () => {
  const f = await fixture();
  await f.service.tick();
  const state = await f.get();
  expect(state.catalog).toEqual([id, trusted, 'other/no-data'].map((id, i) =>
    ({ id, name: id.toUpperCase(), reference: i < 2 ? reference : null })));
  expect(state.engine).toEqual(engine);
  expect(Object.keys(state).sort()).toEqual(['busy', 'catalog', 'config', 'engine', 'history', 'results', 'usage', 'version']);
  expect(state.version).toBe(metadata.version);
  expect(f.summary).toEqual({ version: metadata.version, updatedAt: 0, results: [
    { id, kind: 'lmfpd', model: 'model', checkedAt: 10, samples: 3, status: 'unknown' },
  ] });
  expect(f.calls).toEqual([]);
});

test('schedule changes require unique selected exclusions and a bounded integer budget', async () => {
  const f = await fixture();
  for (const value of [
    {}, null, [], { ...config, enabled: 'true' }, { ...config, dailyLimit: 0.5 }, { ...config, dailyLimit: -1 },
    { ...config, dailyLimit: 10001 }, { enabled: true, targets: [id], dailyLimit: 100 }, { ...config, run: true },
    ...[id, [id, id], [null], ['missing/model'], ['auto/model'], ['openrouter/auto'], ['a/../b'], ['group/m']]
      .map(excluded => ({ ...config, excluded })), '{"__proto__":{"polluted":true}}',
  ]) expect((await f.post('config', value)).status).toBe(400);
  expect((await f.get()).config.enabled).toBe(false);
  expect((await f.post('config', config)).status).toBe(200);
  f.ids = [];
  expect((await f.post('config', { ...config, excluded: [id, trusted] })).status).toBe(400);
  const updated = { ...config, dailyLimit: 0 };
  expect((await f.post('config', updated)).status).toBe(200);
  expect((await f.get()).config).toEqual(updated);
  expect(f.jobs).toEqual([]);
});

test('run requires exactly the ID of a cataloged route with a reference', async () => {
  const f = await fixture();
  for (const value of [
    null, [], {}, id, { id: null }, { id: 'unknown/model' }, { id: 'openrouter/auto' }, { ...job, kind: 'lmfpd' },
    { ...job, model: 'model' }, { ...job, prompt: 'untrusted' },
  ]) expect((await f.post('run', value)).status).toBe(400);
  const missing = await f.post('run', { id: 'other/no-data' });
  expect(missing.status).toBe(400);
  expect((await missing.json()).error).toContain('no reference');
  expect(f.jobs).toEqual([]);
  for (const value of [job, { id: trusted }]) {
    const res = await f.post('run', value, { origin: `http://${host}` });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true });
    expect(f.jobs.at(-1)).toEqual(value);
  }
});

test('every manual action checks current selection even when the display cache is fresh', async () => {
  const f = await fixture();
  for (const action of [job, { id: trusted }]) {
    f.ids = [action.id];
    expect((await f.post('refresh', {})).status).toBe(200);
    f.ids = ['other/model'];
    expect((await f.get()).catalog[0].id).toBe(action.id);
    expect((await f.post('run', action)).status).toBe(400);
    await expect(f.ask(action)).rejects.toThrow('Route unavailable');
  }
  expect(f.jobs).toEqual([]);
  expect(f.calls).toEqual([]);
});

test('a manual run cannot reuse selection read by a pending display refresh', async () => {
  const f = await fixture();
  let finish;
  f.waitForCatalog = () => new Promise(resolve => { finish = resolve; });
  const startup = f.service.tick();
  await Bun.sleep(1);
  f.ids = [];
  f.waitForCatalog = async () => {};
  const run = f.post('run', job);
  await Bun.sleep(1);
  finish();
  await startup;
  expect((await run).status).toBe(400);
  expect(f.jobs).toEqual([]);
});

test('enabled ticks use only current selections, including an empty selection, and stop on discovery failure', async () => {
  const f = await fixture();
  const enabled = { ...config, excluded: [trusted] };
  expect((await f.post('config', enabled)).status).toBe(200);
  const selected = [trusted, 'provider/org/new-model@high'];
  f.ids = selected;
  await f.service.tick();
  expect(f.ticks).toEqual([selected]); // The monitor owns reference and exclusion checks.
  await expect(f.ask(job)).rejects.toThrow('Route unavailable');
  f.ids = [];
  await f.service.tick();
  expect(f.ticks).toEqual([selected, []]);
  const state = await f.get();
  expect(state.catalog).toEqual([]);
  expect(state.config).toEqual(enabled);
  expect(state.error).toBeUndefined();
  expect((await f.post('run', job)).status).toBe(400);
  f.offline = true;
  await f.service.tick();
  expect(f.ticks).toHaveLength(2);
  expect(f.calls).toEqual([]);
});

test('jobs return before completion, exclude other work and redact failures', async () => {
  const f = await fixture();
  let reject;
  f.work = new Promise((_, fail) => { reject = fail; });
  expect((await f.post('run', job)).status).toBe(202);
  expect((await f.post('run', job)).status).toBe(409);
  expect((await f.post('refresh', {})).status).toBe(409);
  expect(f.jobs).toHaveLength(1);
  reject(new Error('Private model reply'));
  await Bun.sleep(1);
  expect((await f.get()).error).toContain('could not finish');
  expect(JSON.stringify(f.summary)).not.toContain('Private');
});

test('state shows a running refresh to every page, and a running check first', async () => {
  const f = await fixture();
  await f.service.tick();
  expect((await f.get()).busy).toBeNull();
  for (const badUpdate of [false, true]) {
    const install = Promise.withResolvers();
    f.badUpdate = badUpdate;
    f.installing = install.promise;
    const refresh = f.post('refresh', {});
    await Bun.sleep(1);
    expect((await f.get()).busy).toEqual({ kind: 'refresh' });
    expect((await f.post('run', job)).status).toBe(409);
    f.state.busy = { kind: 'lmfpd', id };
    expect((await f.get()).busy).toEqual({ kind: 'lmfpd', id });
    f.state.busy = null;
    install.resolve();
    expect((await refresh).status).toBe(badUpdate ? 503 : 200);
    expect((await f.get()).busy).toBeNull();
  }
});

test('stale catalogs are refreshed, failed discovery stops paid work and a later tick recovers', async () => {
  const f = await fixture();
  await f.service.tick();
  await f.service.tick();
  await f.get();
  await f.get();
  expect(f.lists).toBe(1);
  await f.ask({ id });
  f.now += 5 * 60_000;
  f.ids = ['other/no-data'];
  await f.service.tick();
  expect(f.lists).toBe(2);
  expect((await f.post('run', job)).status).toBe(400);
  await expect(f.ask({ id })).rejects.toThrow();
  const schedule = { ...config, excluded: f.ids };
  expect((await f.post('config', schedule)).status).toBe(200);
  f.offline = true;
  expect((await f.post('refresh', {})).status).toBe(503);
  expect((await f.get()).error).not.toContain('Private');
  expect((await f.post('run', job)).status).toBe(503);
  const disabled = { ...schedule, enabled: false };
  expect((await f.post('config', disabled)).status).toBe(200);
  expect((await f.get()).config).toEqual(disabled);
  f.offline = false;
  f.ids = [id];
  f.badTick = true;
  await f.service.tick();
  expect((await f.get()).error).not.toContain('Private');
  f.badUpdate = true;
  const failed = await f.post('refresh', {});
  expect(failed.status).toBe(503);
  expect((await failed.json()).error).toBe('lmfpd could not be updated: offline');
  expect((await f.get()).engine.error).toBe('lmfpd could not be updated: offline');
  f.badUpdate = false;
  expect((await f.post('refresh', {})).status).toBe(200);
  expect(f.updates).toBe(3);
  expect(await f.get()).toMatchObject({ engine });
  expect((await f.get()).error).toBeUndefined();
  f.owns = false;
  expect((await f.post('run', job)).status).toBe(503);
  await expect(f.ask({ id })).rejects.toThrow();
  expect(f.calls).toEqual([{ id }]);
});

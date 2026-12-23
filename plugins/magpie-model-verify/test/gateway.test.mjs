import { expect, spyOn, test } from 'bun:test';
import * as childProcess from 'node:child_process';
import { createGateway, efforts } from '../src/gateway.mjs';

const baseURL = 'http://127.0.0.1:3425/v1';
const provider = 'token-zhang-s-gateway';
const id = `${provider}/claude/claude-opus-5-5`;
const variant = `${provider}/xai/grok-4.7@500k`;
const probe = { id, prompt: 'Pick one.' };
const model = { id, owned_by: provider, display_name: 'Claude Opus 5.5' };
const key = { provider, id: 'key-1', pin: `${provider}/key-1`, kind: 'key', on: true, models: [model] };
const reply = {
  model: 'upstream-claim', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '7' } }],
  usage: { prompt_tokens: 29, completion_tokens: 4, total_tokens: 33,
    prompt_tokens_details: { cached_tokens: 12 }, completion_tokens_details: { reasoning_tokens: 3 } },
};
const attempt = { model: id, done: true, status: 200 };
const route = { ...attempt, id: 123, asked: id, served: 'vendor/other-model', tries: [attempt] };

// Only mocked fetches. Simulate the host removing X-Magpie-Session before
// the gateway resolves a session by its ordinary client header.
function fixture({ accounts = [key], chat = () => Response.json(reply),
  selectedIds = async () => new Set(accounts.flatMap(a => a.models.map(m => m.id))),
  lookup = session => Response.json({ session, seq: 9, route }), timeoutMs, address = baseURL } = {}) {
  const calls = [];
  const sessions = new Set();
  const gateway = createGateway({ baseURL: address, timeoutMs, selectedIds, fetchImpl: async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    const headers = new Headers(init.headers);
    calls.push({ url, ...init, headers });
    if (pathname === '/v1/magpie/accounts') return Response.json({ data: accounts });
    if (pathname === '/v1/chat/completions') {
      sessions.add(headers.get('X-Session-Id'));
      return chat(init);
    }
    const session = searchParams.get('session');
    if (pathname === '/v1/magpie/route' && sessions.has(session)) return lookup(session, searchParams);
    throw new Error('Unexpected request');
  } });
  return { ...gateway, calls };
}

test('catalog lists unique enabled concrete text models and drops account metadata', async () => {
  const models = [model, { ...model, id: `${provider}/second`, display_name: null },
    ...['alias', 'claude/claude-opus-5-5', `${provider}/group/cheap`, `${provider}/auto/m`, `${provider}/openrouter/auto`,
      `${provider}/../m`, `${provider}//m`].map(id => ({ ...model, id })),
    { ...model, id: `${provider}/grouped`, group: true }, { ...model, id: `${provider}/wrong`, owned_by: 'other' },
    { ...model, id: `${provider}/disabled`, enabled: false }, { ...model, id: `${provider}/embed`, kind: 'embedding' },
    { ...model, id: `${provider}/photo`, modalities: { output: ['image'] } }];
  const f = fixture({ accounts: [key, { ...key, user: 'private', models },
    { ...key, on: false, models: [{ ...model, id: `${provider}/off` }] },
    ...['group', 'auto'].map(provider => ({ provider, on: true, models: [{ owned_by: provider, id: `${provider}/m` }] }))] });
  expect(f.calls).toHaveLength(0);
  expect(await f.catalog()).toEqual([{ id, name: model.display_name }, { id: `${provider}/second`, name: `${provider}/second` }]);
  expect(f.calls.map(c => c.url)).toEqual([`${baseURL}/magpie/accounts?models=full`]);
});

test('CLI picks intersect the full inventory even with an injected fetch, and CLI failure never widens access', async () => {
  const numeric = `${provider}/123/4.5`;
  const hidden = `${provider}/hidden`;
  const disabled = `${provider}/disabled`;
  const models = [id, numeric, variant, variant.split('@')[0], hidden, `${provider}/Claude/claude-opus-5-5`, `${provider}/group/one`, 'alias']
    .map(id => ({ id, owned_by: provider }));
  models.push({ id: disabled, owned_by: provider, on: false });
  const lines = [
    '  Routing groups', '  group/one  One', '  alias  An alias', '  Claude',
    `  ${id}   Claude Opus 5.5  off for agents`, `  ${numeric}`, `  ${variant}  Grok`,
    `  ${disabled}  Disabled`, `  ${provider}/group/one  Group`, `  ${provider}/missing  Missing`,
    `    ${hidden}  hint`, ` ${hidden}  hint`, `  More models: ${hidden}`, '  http://127.0.0.1:3425/v1',
  ].join('\r\n');
  const previous = process.env.MAGPIE_EXE;
  process.env.MAGPIE_EXE = '/mock/Magpie CLI/magpie';
  let stdout = lines, failure;
  const cli = spyOn(childProcess, 'execFile').mockImplementation((file, args, options, done) => {
    done(failure, stdout, 'private stderr');
  });
  const calls = [];
  try {
    const gateway = createGateway({ baseURL, fetchImpl: async (url, init) => {
      calls.push(init.method);
      return Response.json({ data: [{ ...key, models }] });
    } });
    expect(cli).not.toHaveBeenCalled();
    expect((await gateway.catalog()).map(m => m.id)).toEqual([id, numeric, variant]);
    const [file, args, options] = cli.mock.calls[0];
    expect(file).toBe(process.env.MAGPIE_EXE);
    expect(args).toEqual(['models']);
    expect(options.shell).toBe(false);
    expect(options.timeout).toBeGreaterThan(0);
    expect(options.timeout).toBeLessThanOrEqual(10000);
    delete process.env.MAGPIE_EXE;
    stdout = 'no models yet · add a provider first';
    expect(await gateway.catalog()).toEqual([]);
    expect(cli.mock.calls[1][0]).toBe('magpie');
    stdout = lines;
    failure = new Error('private stdout and stderr');
    await expect(gateway.catalog()).rejects.toThrow(new Error('Magpie model selection unavailable'));
    await expect(gateway.ask(probe)).rejects.toThrow(new Error('Magpie model selection unavailable'));
    expect(calls).not.toContain('POST');
  } finally {
    cli.mockRestore();
    if (previous === undefined) delete process.env.MAGPIE_EXE;
    else process.env.MAGPIE_EXE = previous;
  }
});

test('probes preserve a selected @ variant and never substitute its base model', async () => {
  const bare = variant.split('@')[0];
  const models = [bare, variant].map(id => ({ id, owned_by: provider }));
  const sent = { ...attempt, model: variant };
  const f = fixture({ accounts: [{ ...key, models }], selectedIds: async () => new Set([variant]),
    lookup: session => Response.json({ session, route: { ...sent, asked: variant, served: variant, tries: [sent] } }) });
  await expect(f.ask({ ...probe, id: bare })).rejects.toThrow(/not selected/);
  expect(await f.ask({ ...probe, id: variant })).toMatchObject({ route: variant, served: variant });
  expect(f.calls.filter(c => c.method === 'POST').map(c => JSON.parse(c.body).model)).toEqual([variant]);
});

test('deselection stops the next paid request even on an enabled account', async () => {
  const picks = new Set([id]);
  const f = fixture({ selectedIds: async () => new Set(picks) });
  expect(await f.catalog()).toHaveLength(1);
  await f.ask(probe);
  picks.clear();
  await expect(f.ask(probe)).rejects.toThrow(/not selected/);
  expect(f.calls.filter(c => c.method === 'POST')).toHaveLength(1);
  expect(await f.catalog()).toEqual([]);
});

test('parallel catalog reads share a selection lookup while a probe waits and checks again', async () => {
  const first = Promise.withResolvers();
  let reads = 0;
  const f = fixture({ selectedIds: async () => ++reads === 1 ? first.promise : new Set() });
  const displays = Promise.all([f.catalog(), f.catalog()]);
  const probeResult = f.ask(probe);
  await Bun.sleep(1);
  expect(reads).toBe(1);
  first.resolve(new Set([id]));
  await expect(probeResult).rejects.toThrow(/not selected/);
  for (const rows of await displays) expect(rows.map(m => m.id)).toEqual([id]);
  expect(reads).toBe(2);
  expect(f.calls.every(c => c.method === 'GET')).toBe(true);
});

test('concurrent nonstreaming probes use separate sessions, exact nested routes and actual token counts', async () => {
  const f = fixture();
  const answers = await Promise.all([f.ask(probe), f.ask({ ...probe, reasoningEffort: 'low' })]);
  for (const answer of answers) expect(answer).toEqual({ text: '7', input: 29, output: 4, route: id, served: route.served });
  const chats = f.calls.filter(c => c.method === 'POST');
  expect(chats).toHaveLength(2);
  const sessions = new Set(), sent = [];
  for (const chat of chats) {
    const session = chat.headers.get('X-Magpie-Session');
    expect(session).toBeTruthy();
    expect(session.length).toBeLessThanOrEqual(128);
    expect(session).toBe(chat.headers.get('X-Session-Id'));
    sessions.add(session);
    expect(chat.url).toBe(`${baseURL}/chat/completions`);
    expect(chat.headers.get('Content-Type')).toBe('application/json');
    const { reasoning_effort: effort, ...body } = JSON.parse(chat.body);
    sent.push(effort);
    expect(body).toEqual({ model: id, messages: [{ role: 'user', content: probe.prompt }], stream: false });
    expect(f.calls.some(c => c.method === 'GET' && c.url === `${baseURL}/magpie/route?session=${session}`)).toBe(true);
  }
  expect(sessions.size).toBe(2);
  expect(sent.sort()).toEqual(['low', undefined]);
  for (const call of f.calls) {
    expect(call.proxy).toBe(false);
    expect(call.redirect).toBe('error');
    expect(call.signal).toBeInstanceOf(AbortSignal);
  }
});

test('briefly waits for pending trace updates without repeating the chat', async () => {
  const f = fixture({ lookup: (session, params) => {
    const after = Number(params.get('after'));
    return Response.json({ session, seq: after + 1, route: { ...route, done: after === 2, served: undefined } });
  }, chat: () => Response.json({ ...reply, choices: [{ finish_reason: 'stop', message: {
    content: [{ type: 'text', text: 'Part' }, { type: 'text', text: ' 2' }] } }] }) });
  expect(await f.ask(probe)).toEqual({ text: 'Part 2', input: 29, output: 4, route: id });
  expect(f.calls.filter(c => c.method === 'POST')).toHaveLength(1);
  expect(f.calls.filter(c => c.url.endsWith('&wait=0.25'))).toHaveLength(2);
  expect(f.calls.at(-1).url).toEndWith('&after=2&wait=0.25');
});

test('rejects missing, failed, grouped, rewritten or fallback routes even when served claims the target', async () => {
  for (const change of [null, { asked: 'other/m' }, { group: 'custom' }, { kind: 'title' }, { rule: {} }, { model: 'other/claude/claude-opus-5-5' },
    { done: false }, { status: 500 }, { status: undefined }, { error: 'private upstream message' },
    { tries: [] }, { tries: undefined }, { tries: [{ ...attempt, status: 429 }, attempt] },
    { tries: [{ ...attempt, model: 'claude/claude-opus-5-5' }] }, { tries: [{ ...attempt, status: 503 }] },
    { tries: [{ ...attempt, done: false }] }, { tries: [{ ...attempt, fail: 'fallback' }] }]) {
    const f = fixture({ lookup: session => Response.json({ session, seq: 9, route: change && { ...route, ...change, served: id } }) });
    const rejected = f.ask(probe);
    await expect(rejected).rejects.toThrow(/route/);
    await expect(rejected).rejects.toMatchObject({ reason: 'route', usage: { input: 29, output: 4 } });
    expect(f.calls.filter(c => c.method === 'POST')).toHaveLength(1);
    expect(f.calls.length).toBeLessThanOrEqual(5);
  }
});

test('rejects a different session or record while waiting', async () => {
  for (const session of ['other', undefined]) {
    const f = fixture({ lookup: () => Response.json({ session, route }) });
    await expect(f.ask(probe)).rejects.toThrow(/session/);
  }
  const f = fixture({ lookup: (session, params) => Response.json(params.has('after')
    ? { session, seq: 21, route } : { session, seq: 20, route: { ...route, id: 122, done: false } }) });
  await expect(f.ask(probe)).rejects.toThrow(/route/);
});

test('rechecks enabled models before sending paid requests', async () => {
  const accounts = [key];
  const f = fixture({ accounts });
  await f.catalog();
  accounts[0] = { ...key, on: false };
  await expect(f.ask(probe)).rejects.toThrow(/unavailable/);
  await expect(f.ask({ ...probe, id: `${provider}/wrong` })).rejects.toThrow(/unavailable/);
  expect(f.calls.every(c => c.method === 'GET')).toBe(true);
  expect(f.calls.at(-1).url).toEndWith(`?models=full&provider=${provider}`);
});

test('only accepts loopback API addresses and normalizes Bun IPv6 and host:port forms', async () => {
  for (const [address, expected] of [['[::1]:3425', 'http://[::1]:3425/v1'], ['localhost:3425', baseURL],
    [`${baseURL}/`, baseURL], ['https://127.0.0.1:1234', 'https://127.0.0.1:1234/v1']]) {
    const f = fixture({ address });
    await f.catalog();
    expect(f.calls[0].url).toBe(`${expected}/magpie/accounts?models=full`);
  }
  for (const address of ['0.0.0.0:3425', 'http://localhost.invalid:3425', 'http://127.0.0.1@remote:3425',
    'http://private@127.0.0.1:3425', 'http://127.1:3425', 'file://localhost:3425', 'http://[::]:3425',
    'http://192.168.0.1:3425', `${baseURL}?key=private`, `${baseURL}#private`, `${baseURL}/../v1`,
    'http://127.0.0.1:0', 'http://127.0.0.1:65536', 'localhost:3425\\@remote', '']) {
    expect(() => fixture({ address })).toThrow('Expected a loopback Magpie gateway address');
  }
});

test('forwards every effort that references were sampled at and bounds the timeout', async () => {
  const f = fixture();
  expect(efforts).toEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  for (const reasoningEffort of efforts) await f.ask({ ...probe, reasoningEffort });
  expect(f.calls.filter(c => c.method === 'POST').map(c => JSON.parse(c.body).reasoning_effort)).toEqual(efforts);
  for (const timeoutMs of [0, 1.5, 300001]) expect(() => fixture({ timeoutMs })).toThrow('Invalid gateway timeout');
  expect(() => fixture({ timeoutMs: 300000 })).not.toThrow();
});

test('invalid selection or probe bounds make no requests', async () => {
  const f = fixture();
  for (const change of [{ id: 'alias' }, { id: 'auto/target' }, { id: 'group/custom' }, { id: 'openrouter/openrouter/auto' },
    { id: 'a/../b' }, { id: 'a/b@' }, { id: 'a/b@c@d' }, { id: 'a/b@c/d' }, { id: 'a/auto@high' },
    { prompt: ' ' }, { prompt: '✓'.repeat(30000) },
    ...[null, '', 'default', 'Low', 'ultra'].map(reasoningEffort => ({ reasoningEffort }))]) {
    await expect(f.ask({ ...probe, ...change })).rejects.toThrow(/parameters/);
  }
  expect(f.calls).toHaveLength(0);
});

test('drops refused, truncated, malformed or oversized replies and invalid counts', async () => {
  for (const change of [{ error: 'private' }, { usage: null }, { usage: { prompt_tokens: -2, completion_tokens: 2 } },
    { usage: { prompt_tokens: 2, completion_tokens: '1' } }, { usage: { prompt_tokens: 100_000_001, completion_tokens: 1 } },
    { choices: [] },
    { choices: [{ finish_reason: 'length', message: { content: '7' } }] },
    { choices: [{ finish_reason: 'stop', message: { content: '7', refusal: 'private' } }] },
    { choices: [{ finish_reason: 'stop', message: { content: ' ' } }] },
    { choices: [{ finish_reason: 'stop', message: { content: 'X'.repeat(65537) } }] }]) {
    const f = fixture({ chat: () => Response.json({ ...reply, ...change }) });
    const rejected = f.ask(probe);
    await expect(rejected).rejects.toThrow(/Magpie/);
    await expect(rejected).rejects.toMatchObject({ usage: 'usage' in change ? undefined : { input: 29, output: 4 } });
  }
  const tooMuch = fixture({ chat: () => new Response('X'.repeat(1024 * 1024 + 1)) });
  await expect(tooMuch.ask(probe)).rejects.toThrow(/size limit/);
});

test('network, HTTP, JSON and route errors disclose no vendor details and never retry the chat', async () => {
  for (const [chat, expected] of [[() => { throw new Error('private'); }, 'Magpie gateway unavailable'],
    [() => new Response('private', { status: 429 }), 'Magpie request failed (HTTP 429)'],
    [() => new Response('private'), 'Invalid Magpie response']]) {
    const f = fixture({ chat });
    await expect(f.ask(probe)).rejects.toThrow(new Error(expected));
    expect(f.calls.filter(c => c.method === 'POST')).toHaveLength(1);
  }
  const denied = fixture({ lookup: () => new Response('private', { status: 403 }) });
  const rejected = denied.ask(probe);
  await expect(rejected).rejects.toThrow(new Error('Magpie request failed (HTTP 403)'));
  await expect(rejected).rejects.toMatchObject({ reason: 'route', usage: { input: 29, output: 4 } });
});

test('a timeout or a stopped check aborts the paid request', async () => {
  for (const timeoutMs of [25, undefined]) {
    const stop = new AbortController();
    const f = fixture({ timeoutMs, chat: ({ signal }) => new Promise((_, reject) => {
      signal.throwIfAborted();
      signal.addEventListener('abort', () => reject(new Error('private')), { once: true });
      if (!timeoutMs) stop.abort();
    }) });
    await expect(f.ask({ ...probe, signal: stop.signal })).rejects.toThrow('Magpie request timed out');
    expect(f.calls.filter(c => c.method === 'POST')).toHaveLength(1);
  }
});

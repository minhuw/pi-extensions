import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createLmfpd, ProbeFailure, runBun, verdict } from '../src/lmfpd.mjs';
import { detect, flag, install, models, post, report } from './fixtures/lmfpd.mjs';

const id = 'relay/anthropic/claude-opus-5-5';
const none = { version: null, builtAt: null, models: null, checkedAt: null, error: null };
const installed = { version: '0.0.1', builtAt: '2026-12-22T07:32:45.044Z', models: models.length, checkedAt: 5, error: null };
const reply = { text: '7, 9', input: 11, output: 2 };
const secrets = { MAGPIE_WEB_KEY: 'SECRET WEB KEY', MAGPIE_ADDR: '[::]:3425', BUN_OPTIONS: '--smol' };
const cleanup = [];

afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
});

function fixture() {
  const directory = mkdtempSync('/tmp/magpie-lmfpd-');
  const home = join(directory, 'lmfpd');
  const previous = Object.fromEntries(Object.keys(secrets).map(key => [key, process.env[key]]));
  Object.assign(process.env, secrets);
  cleanup.push(() => {
    rmSync(directory, { recursive: true, force: true });
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const f = {
    home, at: 5, commands: [], add: options => install(options.cwd), child: detect,
    open() {
      f.lmfpd = createLmfpd({
        directory, now: () => f.at,
        async exec(args, options) {
          f.commands.push({ args, ...options });
          return args[0] === 'add' ? f.add(options) : f.child(args, options);
        },
      });
      return f.lmfpd;
    },
  };
  f.open();
  return f;
}

async function ready(child) {
  const f = fixture();
  await f.lmfpd.update();
  if (child) f.child = child;
  return f;
}

test('references match exact names, dashed versions and one parameter, never a similar model', async () => {
  const { lmfpd } = await ready();
  const opus = { model: 'claude-opus-5.5', name: 'CLAUDE-OPUS-5.5', sources: { 'openrouter/anthropic': 36 }, effort: 'low' };
  for (const route of [id, 'x/claude-opus-5.5', 'x/y/Claude-Opus-5.5@high']) expect(lmfpd.lookup(route)).toEqual(opus);
  expect(lmfpd.lookup('grok/grok-4.7@500k').model).toBe('grok-4.7');
  expect(lmfpd.lookup('x/qwen3-8-max-0902').model).toBe('qwen3.8-max-0902');
  for (const route of ['grok/grok-4.7-build', 'x/grok-4', 'x/grok-4.7@500k@low', 'x/claude-opus-5.5-20261201', 'x/claude-opus-5.5:free',
    'claude-opus-5.5/other', 'x/anthropic-claude-opus-5.5', 'x/claude-opus.5.5', 'x/toString']) expect(lmfpd.lookup(route)).toBeNull();
});

test('the effort follows the references and prefers the provider default, then the cheapest', async () => {
  const { lmfpd } = await ready();
  for (const [model, effort] of [['claude-sonnet-5', null], ['claude-sonnet-4.6', null], ['gpt-6.2-sol', 'medium'],
    ['swe-2.1', 'max'], ['qwen3.8-max-0902', 'minimal']]) expect(lmfpd.lookup(`x/${model}`).effort).toBe(effort);
});

test('an update installs the exact latest release without host secrets and drops its download cache', async () => {
  const f = fixture();
  let finish;
  f.add = async options => {
    await new Promise(resolve => { finish = resolve; });
    install(join(options.env.BUN_INSTALL_CACHE_DIR, 'lmfpd'));
    return install(options.cwd);
  };
  expect(f.lmfpd.state()).toEqual(none);
  expect(f.lmfpd.lookup(id)).toBeNull();
  const updates = [f.lmfpd.update(), f.lmfpd.update()];
  while (!finish) await Bun.sleep(1);
  await expect(f.lmfpd.run({ id, ask: async () => reply })).rejects.toThrow('busy');
  finish();
  await Promise.all(updates);
  expect(f.lmfpd.state()).toEqual(installed);
  expect(f.commands).toHaveLength(1);
  const [{ args, cwd, env }] = f.commands;
  expect(args).toEqual(['add', '--exact', 'lmfpd@latest']);
  expect(cwd).toBe(f.home);
  expect(env.BUN_INSTALL_CACHE_DIR).toStartWith(`${f.home}/`);
  expect(env.PATH).toBe(process.env.PATH);
  for (const name of Object.keys(secrets)) expect(env).not.toHaveProperty(name);
  expect(readdirSync(f.home).sort()).toEqual(['node_modules', 'package.json']);
  expect(JSON.parse(readFileSync(join(f.home, 'package.json'), 'utf8'))).toEqual({ private: true });
});

test('a failed first install is reported and checks fail loudly until a retry works', async () => {
  const f = fixture();
  const { add } = f;
  f.add = () => ({ code: 1, stdout: '', stderr: 'Resolving dependencies\nerror: ConnectionRefused downloading lmfpd\nmore' });
  await expect(f.lmfpd.update()).rejects.toThrow('ConnectionRefused');
  const error = 'lmfpd could not be updated: error: ConnectionRefused downloading lmfpd';
  expect(f.lmfpd.state()).toEqual({ ...none, error });
  await expect(f.lmfpd.run({ id, ask: async () => reply })).rejects.toThrow(new ProbeFailure('lmfpd is not installed.'));
  expect(existsSync(join(f.home, '.cache'))).toBe(false);
  f.add = add;
  await f.lmfpd.update();
  expect(f.lmfpd.state()).toEqual(installed);
});

test('a failed update keeps a readable install, also one from an earlier host, and shows the failure', async () => {
  const f = await ready();
  f.at = 9;
  f.add = () => { throw new Error('spawn failed'); };
  const error = 'lmfpd could not be updated: spawn failed';
  await expect(f.lmfpd.update()).rejects.toThrow(error);
  expect(f.lmfpd.state()).toEqual({ ...installed, error });
  const lmfpd = f.open();
  await expect(lmfpd.update()).rejects.toThrow(error);
  expect(lmfpd.state()).toEqual({ ...installed, checkedAt: null, error });
  expect((await lmfpd.run({ id, ask: async () => reply })).status).toBe('consistent');
  // An update can also fail after it removed or replaced files.
  f.add = ({ cwd }) => { rmSync(join(cwd, 'node_modules'), { recursive: true }); throw new Error('disk full'); };
  await expect(lmfpd.update()).rejects.toThrow('disk full');
  expect(lmfpd.lookup(id)).toBeNull();
  expect(lmfpd.state()).toMatchObject({ version: null, error: 'lmfpd could not be updated: disk full' });
});

test('an ambiguous or unreadable bank is never used', async () => {
  const f = await ready();
  const twin = { ...models[0], id: 'claude-opus-5-5' };
  for (const bank of [{ models: [...models, twin] }, { models: [models[0], models[0]] }, {}]) {
    f.add = ({ cwd }) => install(cwd, { version: '0.0.2', bank });
    await expect(f.lmfpd.update()).rejects.toThrow('lmfpd could not be updated');
    expect(f.lmfpd.state().version).toBeNull();
    expect(f.lmfpd.lookup('x/grok-4.7')).toBeNull();
  }
});

test('the CLI gets the loopback relay and the token in its environment, without anything from the host', async () => {
  const f = await ready();
  for (const [route, effort] of [[id, 'low'], ['x/claude-sonnet-5', undefined]]) {
    const asked = [];
    await f.lmfpd.run({ id: route, async ask(request) { asked.push(request); return reply; } });
    const { args, cwd, env, timeout } = f.commands.at(-1);
    const url = flag(args, '-b');
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    expect(args).toEqual([join(f.home, 'node_modules/lmfpd/bin/fpd.js'), '-b', url, '-m', route, '-a', 'chatcompletion',
      '--no-stream', '--timeout', '270', '--json', ...(effort ? ['-e', effort] : [])]);
    expect(cwd).toBe(f.home);
    expect(timeout).toBe(15 * 60_000);
    expect(env.API_KEY).toMatch(/^[0-9a-f]{64}$/);
    expect(args.join()).not.toContain(env.API_KEY);
    expect(Object.keys(env).filter(name => !['PATH', 'HOME', 'TMPDIR', 'API_KEY'].includes(name))).toEqual([]);
    expect(asked).toEqual(Array(3).fill({ prompt: 'PRIVATE PROMPT', reasoningEffort: effort }));
    await expect(fetch(url, { proxy: false })).rejects.toThrow(); // The relay ends with the run.
  }
  expect(new Set(f.commands.slice(1).map(({ env }) => env.API_KEY)).size).toBe(2);
});

test('the relay serves only this run, model and number of requests', async () => {
  const f = await ready(async (args, options) => {
    const key = options.env.API_KEY;
    const statuses = [];
    const url = `${flag(args, '-b')}/chat/completions`;
    for (const wrong of ['', 'undefined', key.slice(1), 'é'.repeat(32), '0'.repeat(64)]) {
      statuses.push((await fetch(url, { method: 'POST', body: '{}', proxy: false, headers: { Authorization: `Bearer ${encodeURI(wrong)}` } })).status);
    }
    expect(statuses).toEqual(Array(5).fill(401));
    const headers = { Authorization: `Bearer ${key}` };
    expect((await fetch(url, { headers, proxy: false })).status).toBe(404);
    expect((await fetch(url.replace('/chat/completions', '/models'), { headers, proxy: false })).status).toBe(404);
    const user = { role: 'user', content: 'x' };
    for (const change of [{ model: 'x/grok-4.7' }, { model: undefined }, { messages: [] }, { messages: [user, user] }, { messages: user },
      { messages: [{ role: 'system', content: 'x' }] }, { messages: [{ role: 'user', content: [user] }] }, { messages: [null] }]) {
      expect((await post(args, key, change)).status).toBe(400);
    }
    expect((await fetch(url, { method: 'POST', body: '{', headers, proxy: false })).status).toBe(400);
    expect((await post(args, key, { padding: 'x'.repeat(65 * 1024) })).status).toBe(413);
    expect(asked).toBe(0);
    const first = await post(args, key);
    expect(await first.json()).toEqual({ id: 'verify-1', model: id,
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: reply.text } }],
      usage: { prompt_tokens: 11, completion_tokens: 2, total_tokens: 13 } });
    const rest = await Promise.all(Array.from({ length: 7 }, () => post(args, key)));
    expect(rest.map(response => response.status).sort()).toEqual([200, 200, 200, 200, 200, 429, 429]);
    return { code: 0, stdout: JSON.stringify(report), stderr: '' };
  });
  let asked = 0;
  await f.lmfpd.run({ id, async ask() { asked++; return reply; } });
  expect(asked).toBe(6);
});

test('a failed call reaches the CLI as a fixed message and an unexpected error fails the run', async () => {
  const f = await ready();
  const result = await f.lmfpd.run({ id, async ask() { throw new ProbeFailure('Gateway route could not be verified.'); } });
  expect(result).toMatchObject({ status: 'error', closest: null, samples: 0, detail: 'No usable reply: Gateway route could not be verified.' });
  const failed = { state: 'failed', received: 0, requested: 300, error: 'Gateway route could not be verified.' };
  expect(result.evidence).toMatchObject({ decision: 'unscorable', probability: null, ranking: [], samples: [failed, failed, failed] });
  const seen = [];
  f.child = async (args, { env }) => {
    seen.push(await (await post(args, env.API_KEY)).text());
    return { code: 0, stdout: JSON.stringify(report), stderr: '' };
  };
  const bug = new Error('PRIVATE DATABASE ERROR');
  await expect(f.lmfpd.run({ id, async ask() { throw bug; } })).rejects.toBe(bug);
  expect(seen).toEqual(['{"error":{"message":"Gateway request failed."}}']);
});

test('only a detection report from exit code 0 or 1 is scored', async () => {
  const f = await ready();
  const text = JSON.stringify(report);
  for (const [code, stdout] of [[1, ''], [0, '{}'], [0, 'null'], [130, text], [143, text], [0, JSON.stringify({ ...report, schema: 'fpd-detection-v2' })]]) {
    f.child = () => ({ code, stdout, stderr: '\nError: The reference bank is broken.\nUse --help for usage.\n' });
    await expect(f.lmfpd.run({ id })).rejects.toThrow(new ProbeFailure(`lmfpd exited with code ${code}: Error: The reference bank is broken.`));
  }
  f.child = () => ({ code: 1, stdout: text, stderr: '' });
  expect((await f.lmfpd.run({ id })).status).toBe('consistent');
  f.child = () => { throw Object.assign(new Error('Command failed'), { killed: true }); };
  await expect(f.lmfpd.run({ id })).rejects.toThrow('did not finish within 15 minutes');
  await expect(f.lmfpd.run({ id: 'x/unknown' })).rejects.toThrow('no reference');
});

test('a run excludes updates and other runs and drains outstanding calls', async () => {
  const f = await ready();
  const gate = Promise.withResolvers();
  let settled = 0;
  f.child = async (args, { env }) => {
    void post(args, env.API_KEY).catch(() => {});
    while (!asked) await Bun.sleep(1);
    return { code: 0, stdout: JSON.stringify(report), stderr: '' };
  };
  let asked = false;
  const run = f.lmfpd.run({ id, async ask() { asked = true; await gate.promise; settled++; return reply; } });
  await expect(f.lmfpd.update()).rejects.toThrow('running');
  await expect(f.lmfpd.run({ id })).rejects.toThrow('busy');
  await Bun.sleep(20);
  await expect(f.lmfpd.update()).rejects.toThrow('running');
  gate.resolve();
  await run;
  expect(settled).toBe(1);
  await f.lmfpd.update();
});

test('a real child process sees only the minimal environment and dies when the check is stopped', async () => {
  const f = fixture();
  f.add = ({ cwd }) => install(cwd, { cli: `
    const [url, , id] = process.argv.slice(3);
    await fetch(url + '/chat/completions', { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.API_KEY },
      body: JSON.stringify({ model: id, messages: [{ role: 'user', content: JSON.stringify({ env: process.env, pid: process.pid }) }] }) });
    if (id !== 'x/grok-4.7') setTimeout(() => {}, 60_000);
    else console.log(${JSON.stringify(JSON.stringify(report))});
  ` });
  f.child = runBun;
  await f.lmfpd.update();
  let seen;
  const ask = async ({ prompt }) => { seen = JSON.parse(prompt); return reply; };
  // The stand-in report ranks Opus first.
  expect((await f.lmfpd.run({ id: 'x/grok-4.7', ask })).status).toBe('mismatch');
  expect(Object.keys(seen.env).filter(name => !/^(PATH|HOME|TMPDIR|API_KEY|__CF.*)$/.test(name))).toEqual([]);
  expect(JSON.stringify(seen.env)).not.toContain('SECRET');
  const stop = new AbortController();
  const started = Date.now();
  await expect(f.lmfpd.run({ id, signal: stop.signal, async ask(request) {
    stop.abort();
    return ask(request);
  } })).rejects.toThrow(new ProbeFailure('Interrupted before completion.'));
  expect(Date.now() - started).toBeLessThan(10_000);
  for (let i = 0; i < 100; i++) {
    try { process.kill(seen.pid, 0); } catch { break; }
    await Bun.sleep(10);
  }
  expect(() => process.kill(seen.pid, 0)).toThrow();
  await expect(f.lmfpd.run({ id, signal: stop.signal, ask })).rejects.toThrow('Interrupted');
});

test('the verdict needs a calibrated ranking of three replies with at least 95% confidence', () => {
  const reference = { model: 'claude-opus-5.5', sources: { 'openrouter/anthropic': 36 }, effort: 'low',
    version: '0.0.1', bank: { builtAt: '2026-12-22', models: 89 } };
  function assess(analysis, { expected = reference.model, samples = [], error } = {}) {
    const [round] = structuredClone(report.rounds);
    samples.forEach((sample, i) => { round.samples[i] = { count: 0, expectedCount: 300, ...sample }; });
    round.analysis = analysis && { ...round.analysis, ...analysis };
    return verdict({ ...report, rounds: [{ ...round, error }] }, { ...reference, model: expected });
  }
  const failed = { state: 'failed', error: 'Only 12 valid numbers.' };

  const real = assess({});
  expect(real).toMatchObject({ status: 'consistent', closest: 'claude-opus-5.5', samples: 3,
    detail: 'Closest to claude-opus-5.5 at 99.9% confidence, as expected.' });
  const { version, bank, effort, sources } = reference;
  expect(real.evidence).toEqual({
    type: 'lmfpd', version, bank, expected: 'claude-opus-5.5', sources, effort, threshold: 0.95,
    decision: 'scored', label: 'Calibrated ranking', reason: 'Confidence is a closed-set probability within the reference bank.',
    probability: report.rounds[0].analysis.probability,
    ranking: report.rounds[0].analysis.results.slice(0, 5)
      .map(({ display_name: name, ...row }, i) => ({ rank: i + 1, name, ...row })),
    samples: ['truncated', 'complete', 'truncated'].map(state => ({ state, received: 300, requested: 300 })),
  });
  expect(JSON.stringify(real)).not.toContain('PRIVATE');

  const { results } = report.rounds[0].analysis;
  const mismatch = assess({ probability: 0.95 }, { expected: results[7].model });
  expect(mismatch).toMatchObject({ status: 'mismatch', closest: 'claude-opus-5.5',
    detail: `Closest to claude-opus-5.5 at 95% confidence instead of ${results[7].model}.` });
  expect(mismatch.evidence.ranking.map(row => row.rank)).toEqual([1, 2, 3, 4, 5, 8]);
  for (const expected of [reference.model, results[7].model]) {
    expect(assess({ probability: 0.94999 }, { expected })).toMatchObject({ status: 'unknown', closest: 'claude-opus-5.5',
      detail: 'Closest to claude-opus-5.5 at 94.9% confidence, below the required 95%.' });
  }
  expect(assess({ probability: null, probability_status: 'unavailable' })).toMatchObject({ status: 'unknown',
    detail: 'lmfpd reported no confidence for these replies.' });
  expect(assess({ probability_status: 'unavailable' }).status).toBe('unknown');
  expect(assess({ decision: 'later' }).status).toBe('unknown');

  const partial = assess({ decision: 'partial', probability: null, probability_status: 'unavailable' }, { samples: [failed] });
  expect(partial).toMatchObject({ status: 'unknown', closest: 'claude-opus-5.5', samples: 2, evidence: { decision: 'partial' },
    detail: 'Only 2 of 3 replies were usable, so lmfpd reported no confidence.' });
  expect(partial.evidence.samples[0]).toEqual({ state: 'failed', received: 0, requested: 300, error: failed.error });
  const unlike = { decision: 'not_model', probability: null, probability_status: 'unavailable', prediction: '', results: [] };
  for (const samples of [[], [failed]]) {
    expect(assess(unlike, { samples })).toMatchObject({ status: 'suspicious', closest: null, samples: 3 - samples.length,
      evidence: { decision: 'not_model', ranking: [] } });
  }
  const cancelled = { state: 'cancelled' };
  expect(assess(undefined, { samples: [cancelled, failed, failed], error: 'No valid samples.' })).toMatchObject({
    status: 'error', closest: null, samples: 0, detail: `No usable reply: ${failed.error}`,
    evidence: { decision: 'unscorable', label: 'No usable reply', reason: 'No valid samples.', probability: null },
  });
  expect(assess(undefined, { samples: [cancelled, cancelled, cancelled], error: 'No valid samples.' }).detail)
    .toBe('No usable reply: No valid samples.');
});

import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { efforts } from './gateway.mjs';

// lmfpd sends three samples and retries each one once.
export const maxCalls = 6;
const threshold = 0.95;
const MINUTE = 60_000;

// The message is fixed or comes from lmfpd itself. It is safe to store with the run.
export class ProbeFailure extends Error {}

const inherit = names => Object.fromEntries(names.filter(name => process.env[name] !== undefined)
  .map(name => [name, process.env[name]]));
const basics = ['PATH', 'HOME', 'TMPDIR'];
const proxies = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'];

export function runBun(args, options) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, args, {
      shell: false, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024, ...options,
    }, (error, stdout, stderr) => {
      // A nonzero exit can carry a report. Any other error means that the process never finished.
      if (error && !Number.isInteger(error.code)) reject(error);
      else resolve({ code: error?.code ?? 0, stdout, stderr });
    });
  });
}

function firstLine(text, pattern = /\S/) {
  return (text.split(/\r?\n/).find(line => pattern.test(line)) ?? 'no error message').trim().slice(0, 300);
}

// The child cannot authenticate to the gateway. Serve this run's model to this run's child only.
function startRelay({ id, effort, ask }) {
  const key = randomBytes(32).toString('hex');
  const expected = Buffer.from(`Bearer ${key}`);
  const asked = [];
  let failure;
  const refuse = (status, message) => Response.json({ error: { message } }, { status });
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0, idleTimeout: 0, maxRequestBodySize: 64 * 1024,
    async fetch(request) {
      const given = Buffer.from(request.headers.get('authorization') ?? '');
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return refuse(401, 'Unauthorized.');
      if (request.method !== 'POST' || new URL(request.url).pathname !== '/v1/chat/completions') return refuse(404, 'Not found.');
      const body = await request.json().catch(() => null);
      const messages = Array.isArray(body?.messages) ? body.messages : [];
      if (body?.model !== id || messages.length !== 1 || messages[0]?.role !== 'user' || typeof messages[0].content !== 'string') {
        return refuse(400, 'Unexpected request.');
      }
      if (asked.length >= maxCalls) return refuse(429, 'Request limit reached.');
      const reply = ask({ prompt: messages[0].content, reasoningEffort: effort ?? undefined });
      const number = asked.push(reply);
      try {
        const { text, input, output } = await reply;
        return Response.json({
          id: `verify-${number}`, model: id,
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: text } }],
          usage: { prompt_tokens: input, completion_tokens: output, total_tokens: input + output },
        });
      } catch (error) {
        if (error instanceof ProbeFailure) return refuse(502, error.message);
        failure ??= error;
        return refuse(502, 'Gateway request failed.');
      }
    },
  });
  return {
    key, url: `http://127.0.0.1:${server.port}/v1`,
    // Drain outstanding calls so that their usage is recorded before the runner is released.
    async stop() {
      server.stop(true);
      await Promise.allSettled(asked);
      if (failure) throw failure;
    },
  };
}

// The relay's own status would read like an answer from the gateway.
const reasonOf = sample => sample.error?.replace(/^HTTP 502: /, '');
const accepted = sample => sample.state === 'complete' || sample.state === 'truncated';

// reference is the lookup result with the lmfpd version and bank that scored the report.
export function verdict(report, { model: expected, sources, effort, version, bank }) {
  const { samples, analysis, error } = report.rounds[0];
  const usable = samples.filter(accepted).length;
  // lmfpd omits the decision only when it ranked all three replies.
  const decision = analysis ? analysis.decision ?? 'scored' : 'unscorable';
  const probability = analysis?.probability ?? null;
  const closest = analysis?.prediction || null;
  const calibrated = decision === 'scored' && analysis.probability_status === 'reference_calibrated' && probability !== null;
  // Round down so that a confidence below the threshold never reads as 95%.
  const percent = `${Math.floor(probability * 1000) / 10}%`;
  let status = 'unknown', detail;
  if (!usable) {
    status = 'error';
    detail = `No usable reply: ${samples.map(reasonOf).find(Boolean) ?? error}`;
  } else if (decision === 'not_model') {
    status = 'suspicious';
    detail = 'The replies do not look like numbers chosen by a language model.';
  } else if (!calibrated) {
    detail = usable < samples.length
      ? `Only ${usable} of ${samples.length} replies were usable, so lmfpd reported no confidence.`
      : 'lmfpd reported no confidence for these replies.';
  } else if (probability < threshold) {
    detail = `Closest to ${closest} at ${percent} confidence, below the required 95%.`;
  } else if (closest === expected) {
    status = 'consistent';
    detail = `Closest to ${closest} at ${percent} confidence, as expected.`;
  } else {
    status = 'mismatch';
    detail = `Closest to ${closest} at ${percent} confidence instead of ${expected}.`;
  }
  const ranking = (analysis?.results ?? []).map(({ model, display_name: name, score, probability }, i) =>
    ({ rank: i + 1, model, name, score, probability: probability ?? null }));
  return {
    status, detail, closest, samples: usable,
    evidence: {
      type: 'lmfpd', version, bank, expected, sources, effort, threshold,
      decision, label: analysis?.evidence.label ?? 'No usable reply', reason: analysis?.evidence.reason ?? error, probability,
      ranking: ranking.filter(({ rank, model }) => rank <= 5 || model === expected),
      // Never copy challenges, outputs or sample texts out of the report.
      samples: samples.map(sample => {
        const reason = reasonOf(sample);
        return { state: sample.state, received: sample.count, requested: sample.expectedCount, ...(reason && { error: reason }) };
      }),
    },
  };
}

export function createLmfpd({ directory, exec = runBun, now = Date.now }) {
  const home = join(directory, 'lmfpd');
  const root = join(home, 'node_modules', 'lmfpd');
  let current = null, checkedAt = null, error = null;
  let updating, running = false;

  async function add() {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const manifest = join(home, 'package.json');
    if (!existsSync(manifest)) writeFileSync(manifest, '{"private":true}\n');
    // Each release adds about 37 MB to the cache, several times a day.
    const cache = join(home, '.cache');
    try {
      const { code, stderr } = await exec(['add', '--exact', 'lmfpd@latest'], {
        cwd: home, timeout: 5 * MINUTE, env: { ...inherit([...basics, ...proxies]), BUN_INSTALL_CACHE_DIR: cache },
      });
      if (code !== 0) throw new Error(firstLine(stderr, /^error/i));
    } finally {
      await rm(cache, { recursive: true, force: true });
    }
  }

  async function load() {
    const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    const bank = JSON.parse(await readFile(join(root, 'data', 'unified_bank.json'), 'utf8'));
    const references = new Map();
    for (const { id: model, display_name: name, sources, reference_efforts } of bank.models) {
      const sampled = new Set(reference_efforts.map(({ effort }) => effort?.toLowerCase()));
      const effort = sampled.has('default') ? null : efforts.find(value => sampled.has(value)) ?? null;
      for (const alias of new Set([model, model.replace(/(\d)\.(?=\d)/g, '$1-')])) {
        if (references.has(alias)) throw new Error(`Two bank models share the name ${alias}`);
        references.set(alias, { model, name, sources, effort });
      }
    }
    return { version, bank: { builtAt: bank.built_at, models: bank.models.length }, references };
  }

  async function install() {
    let failure;
    // Offer the install of an earlier host while the registry answers.
    current ??= await load().catch(() => null);
    try {
      await add();
    } catch (cause) {
      failure = cause;
    }
    // A failed update can leave the old files, new ones or neither. Trust only what is on disk now.
    try {
      current = await load();
    } catch (cause) {
      current = null;
      failure ??= cause;
    }
    error = failure ? `lmfpd could not be updated: ${firstLine(failure.message)}` : null;
    if (failure) throw new Error(error);
    checkedAt = now();
  }

  async function update() {
    if (running) throw new Error('lmfpd is running');
    updating ??= install().finally(() => { updating = undefined; });
    return updating;
  }

  function state() {
    return {
      version: current?.version ?? null, builtAt: current?.bank.builtAt ?? null, models: current?.bank.models ?? null,
      checkedAt, error,
    };
  }

  // Only exact names count. grok-4.7-build is a different model from grok-4.7.
  function lookup(id) {
    const name = id.slice(id.lastIndexOf('/') + 1).toLowerCase().replace(/@[^@]*$/, '');
    return current?.references.get(name) ?? null;
  }

  async function run({ id, ask, signal }) {
    if (running || updating) throw new Error('lmfpd is busy');
    if (!current) throw new ProbeFailure('lmfpd is not installed.');
    const reference = lookup(id);
    if (!reference) throw new ProbeFailure('lmfpd has no reference for this model.');
    const { version, bank } = current;
    const { effort } = reference;
    running = true;
    const relay = startRelay({ id, effort, ask });
    let result;
    try {
      result = await exec([
        join(root, 'bin', 'fpd.js'), '-b', relay.url, '-m', id, '-a', 'chatcompletion',
        '--no-stream', '--timeout', '270', '--json', ...(effort ? ['-e', effort] : []),
      ], { cwd: home, timeout: 15 * MINUTE, signal, env: { ...inherit(basics), API_KEY: relay.key } });
    } catch (cause) {
      if (signal?.aborted) throw new ProbeFailure('Interrupted before completion.');
      throw new ProbeFailure(cause.killed ? 'lmfpd did not finish within 15 minutes.' : `lmfpd could not run: ${firstLine(cause.message)}`);
    } finally {
      try {
        await relay.stop();
      } finally {
        running = false;
      }
    }
    const { code, stdout, stderr } = result;
    let report;
    try {
      report = JSON.parse(stdout);
    } catch {
      // Without a report, stderr has the reason.
    }
    if (![0, 1].includes(code) || report?.schema !== 'fpd-detection-v1') {
      throw new ProbeFailure(`lmfpd exited with code ${code}: ${firstLine(stderr)}`);
    }
    return verdict(report, { ...reference, version, bank });
  }

  return { update, state, lookup, run };
}

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';

// Cheapest first.
export const efforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function gatewayURL(address) {
  // MAGPIE_ADDR is host:port. Accept the corresponding local API URL too.
  const match = typeof address === 'string' && /^(?:(https?):\/\/)?(127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})(?:\/v1)?\/?$/.exec(address);
  if (!match || Number(match[3]) > 65535) throw new Error('Expected a loopback Magpie gateway address');
  const [, scheme = 'http', host, port] = match;
  return `${scheme}://${host === 'localhost' ? '127.0.0.1' : host}:${port}/v1`;
}

export function concrete(id) {
  return typeof id === 'string' && id.length <= 256 &&
    /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._:+-]*)+(?:@[a-z0-9][a-z0-9._:+-]*)?$/i.test(id) &&
    !/(?:^|\/)(?:group|auto)(?:$|[/:@])/i.test(id);
}

// v0.1.6655 providers_cli.go prints the picked routes, including those off
// for agents. The host supplies its own executable even outside PATH.
function cliSelection(timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(process.env.MAGPIE_EXE || 'magpie', ['models'], {
      shell: false, timeout: Math.min(timeoutMs, 5000), killSignal: 'SIGKILL',
      maxBuffer: 4 * 1024 * 1024, env: { ...process.env, NO_COLOR: '1' },
    }, (error, stdout) => {
      if (error) return reject(error);
      const ids = new Set();
      for (const line of stdout.split(/\r?\n/)) {
        // Exactly two leading spaces. Labels are optional, hints use four.
        const id = /^  (\S+)/.exec(line)?.[1];
        if (concrete(id)) ids.add(id);
      }
      resolve(ids);
    });
  });
}

// models=full includes unselected models. /v1/models omits agents-off picks.
function* enabledModels(data) {
  if (!Array.isArray(data)) throw new Error('Invalid Magpie account catalog');
  for (const account of data) {
    if (account?.on !== true || !Array.isArray(account.models)) continue;
    for (const model of account.models) {
      if (!concrete(model?.id) || model.id.split('/', 1)[0] !== account.provider || model.owned_by !== account.provider ||
          model.group || model.enabled === false || model.on === false || (model.kind && model.kind !== 'chat')) continue;
      const { input, output } = model.modalities ?? {};
      if ([input, output, model.output_modalities].some(list => Array.isArray(list) && !list.includes('text'))) continue;
      yield model;
    }
  }
}

function successful(item) {
  return item?.done === true && Number.isInteger(item.status) && item.status >= 200 && item.status < 300 && !item.error && !item.fail;
}

function verifiedRoute(route, id) {
  const attempt = route?.tries?.[0];
  if (!successful(route) || route.asked !== id || route.model !== id || route.kind || route.group || route.rule || route.nested?.length ||
      !Array.isArray(route.tries) || route.tries.length !== 1 || !successful(attempt) || attempt.model !== id) {
    throw new Error('Magpie could not verify a single successful route to the requested model');
  }
  // Served is a vendor claim. Never use it as evidence of the route.
  const served = route.served;
  return typeof served === 'string' && (/^[a-z0-9][a-z0-9._:/+-]{0,255}$/i.test(served) || concrete(served))
    ? { route: id, served } : { route: id };
}

export class RejectedReply extends Error {
  constructor(message, usage, reason = 'invalid') {
    super(message);
    this.usage = usage;
    this.reason = reason;
  }
}

export function validTokenCounts(input, output) {
  return [input, output].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 100_000_000);
}

function completion(reply, usage) {
  const choice = reply?.choices?.[0];
  const message = choice?.message;
  if (choice?.finish_reason === 'length') throw new RejectedReply('Magpie reply reached the output token limit', usage, 'length');
  if (reply?.error || !Array.isArray(reply?.choices) || reply.choices.length !== 1 || choice?.finish_reason !== 'stop' ||
      !message || message.refusal || message.tool_calls?.length) throw new RejectedReply('Incomplete Magpie chat reply', usage);
  const content = message.content;
  const text = Array.isArray(content) && content.every(part => part?.type === 'text' && typeof part.text === 'string')
    ? content.map(part => part.text).join('') : content;
  if (typeof text !== 'string' || !text.trim() || text.length > 65536) throw new RejectedReply('Invalid Magpie answer', usage);
  if (!usage) throw new RejectedReply('Missing or invalid Magpie token counts');
  return { text, ...usage };
}

export function createGateway({ baseURL, fetchImpl = fetch, timeoutMs = 240000, selectedIds = () => cliSelection(timeoutMs) }) {
  const base = gatewayURL(baseURL);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) throw new Error('Invalid gateway timeout');

  let pending;
  async function selection(fresh = false) {
    // Share concurrent catalog reads. Never authorize a probe from a read
    // that could have captured the selection before the probe started.
    while (fresh && pending) await pending;
    if (!pending) {
      pending = Promise.resolve().then(() => selectedIds()).catch(() => {
        // execFile errors can include private stdout and stderr.
        throw new Error('Magpie model selection unavailable');
      }).finally(() => { pending = undefined; });
    }
    return pending;
  }

  async function request(path, signal, limit, options = {}) {
    // Magpie's opens.js adds local authentication on the gateway port.
    // Keep network and parsing errors private, including any upstream body.
    let response;
    try {
      response = await fetchImpl(base + path, { method: 'GET', ...options, signal, proxy: false, redirect: 'error' });
      if (!response.ok || Number(response.headers.get('content-length')) > limit) {
        await response.body?.cancel();
      } else {
        const chunks = [];
        let size = 0;
        for await (const chunk of response.body) {
          size += chunk.byteLength;
          if (size > limit) break;
          chunks.push(chunk);
        }
        if (size <= limit) return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
      }
    } catch {
      if (signal.aborted) throw new Error('Magpie request timed out');
      throw new Error(response ? 'Invalid Magpie response' : 'Magpie gateway unavailable');
    }
    if (!response.ok) throw new Error(`Magpie request failed (HTTP ${response.status})`);
    throw new Error('Magpie response exceeded the size limit');
  }

  async function accounts(provider, signal) {
    const query = provider ? `&provider=${encodeURIComponent(provider)}` : '';
    const reply = await request(`/magpie/accounts?models=full${query}`, signal, 16 * 1024 * 1024);
    return enabledModels(reply?.data);
  }

  async function catalog() {
    const entries = new Map();
    const [available, selected] = await Promise.all([
      accounts(null, AbortSignal.timeout(Math.min(timeoutMs, 10000))), selection(),
    ]);
    for (const { id, display_name: name } of available) {
      if (!selected.has(id)) continue;
      const label = typeof name === 'string' && name.trim() && name.length <= 256 && !/[\p{Cc}\p{Cf}]/u.test(name) ? name : id;
      entries.set(id, { id, name: label });
    }
    return [...entries.values()];
  }

  async function routeFor(id, session, signal) {
    // session_route.go can publish the last try just before marking the
    // route done. Only wait for a pending record, never replay the chat.
    const path = `/magpie/route?session=${session}`;
    const stop = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
    let record = await request(path, stop, 65536);
    for (let i = 0; i < 2 && record?.session === session && record.route?.done === false; i++) {
      const { seq, route } = record;
      if (!Number.isSafeInteger(seq) || seq <= 0) break;
      record = await request(`${path}&after=${seq}&wait=0.25`, stop, 65536);
      if (record?.route?.id !== route.id || !(record?.seq > seq)) throw new Error('Unconfirmed Magpie route');
    }
    if (record?.session !== session) throw new Error('Unconfirmed Magpie session');
    return verifiedRoute(record.route, id);
  }

  async function ask({ id, prompt, reasoningEffort, signal: stop }) {
    if (!concrete(id) || typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > 65536 ||
        (reasoningEffort !== undefined && !efforts.includes(reasoningEffort))) {
      throw new Error('Invalid Magpie probe parameters');
    }
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = stop ? AbortSignal.any([stop, timeout]) : timeout;
    const provider = id.split('/', 1)[0];
    // Recheck the enabled accounts before each paid request, including jobs
    // scheduled from an old catalog.
    const available = await accounts(provider, AbortSignal.any([signal, AbortSignal.timeout(10000)]));
    if (![...available].some(model => model.id === id)) throw new Error('Model unavailable on enabled Magpie accounts');
    const session = `model-verify-${randomUUID()}`;
    // internal/plugin/host.js strips X-Magpie-Session from plugin fetches.
    // gateway.go sessionOf also accepts X-Session-Id with the same value.
    const headers = { 'Content-Type': 'application/json', 'X-Magpie-Session': session, 'X-Session-Id': session };
    if (!(await selection(true)).has(id)) throw new Error('Model not selected in Magpie');
    if (signal.aborted) throw new Error('Magpie request timed out');
    const reply = await request('/chat/completions', signal, 1024 * 1024, {
      method: 'POST', headers,
      body: JSON.stringify({ model: id, messages: [{ role: 'user', content: prompt }],
        reasoning_effort: reasoningEffort, stream: false }),
    });
    // A rejected sample can still be billable, even when the route lookup fails.
    const { prompt_tokens: input, completion_tokens: output } = reply?.usage ?? {};
    const usage = validTokenCounts(input, output) ? { input, output } : undefined;
    let route;
    try {
      route = await routeFor(id, session, signal);
    } catch (error) {
      throw new RejectedReply(error.message, usage, 'route');
    }
    return { ...completion(reply, usage), ...route };
  }

  return { catalog, ask };
}

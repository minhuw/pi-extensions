import { randomBytes, timingSafeEqual } from 'node:crypto';
import { concrete } from './gateway.mjs';
import metadata from '../package.json' with { type: 'json' };

export const port = metadata.magpie.page.service.port;
export const bodyLimit = 64 * 1024;
const host = `127.0.0.1:${port}`;
const origin = `http://${host}`;
const routes = new Map([
  ['/api/state', 'GET'], ['/api/evidence', 'GET'],
  ['/api/config', 'POST'], ['/api/run', 'POST'], ['/api/refresh', 'POST'],
]);
const secure = {
  'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
};
const fields = (value, names) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every(key => names.includes(key));

function validConfig(body) {
  return fields(body, ['enabled', 'excluded', 'dailyLimit']) && typeof body.enabled === 'boolean'
    && Number.isInteger(body.dailyLimit) && body.dailyLimit >= 0 && body.dailyLimit <= 10_000
    && Array.isArray(body.excluded) && new Set(body.excluded).size === body.excluded.length
    && body.excluded.every(concrete);
}

export function createService({ directory, gateway, lmfpd, createMonitor, html, owns, writeSummary, now = Date.now }) {
  if (!html.includes('__VERIFY_PAGE_TOKEN__')) throw new Error('Missing dashboard token placeholder');
  const token = randomBytes(32).toString('hex');
  const nonce = randomBytes(24).toString('base64');
  const page = html.replaceAll('__VERIFY_PAGE_TOKEN__', token).replaceAll(/<script(?=[\s>])/gi, `<script nonce="${nonce}"`);
  const pageHeaders = {
    ...secure, 'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self' ${origin}; frame-ancestors 'self' wails://localhost http://wails.localhost; base-uri 'none'; form-action 'none'`,
  };
  let catalog = new Map();
  let catalogTime = null, loading, refreshing = false, ticking = false;
  let catalogError, jobError, summaryError;
  const monitor = createMonitor({
    directory, lmfpd, now,
    gateway: {
      async ask(request) {
        if (!owns() || !catalog.has(request.id)) throw new Error('Route unavailable');
        return gateway.ask(request);
      },
    },
  });

  async function loadCatalog(force = false) {
    // A pending read may have captured the selection before this request.
    if (force && loading && (!await loading || !owns())) return false;
    if (loading) return loading;
    if (!force && catalogTime !== null && now() - catalogTime < 5 * 60_000) return true;
    loading = Promise.resolve().then(() => gateway.catalog()).then(rows => {
      catalog = new Map(rows.filter(({ id }) => concrete(id)).map(({ id, name }) => [id, { id, name }]));
      catalogTime = now();
      catalogError = undefined;
      return true;
    }).catch(() => {
      catalog.clear();
      catalogTime = null;
      catalogError = 'The gateway catalog is unavailable. Retry the refresh.';
      return false;
    }).finally(() => { loading = undefined; });
    return loading;
  }

  function snapshot() {
    const state = monitor.snapshot();
    return {
      ...state, version: metadata.version, error: catalogError || jobError || summaryError,
      engine: lmfpd.state(), busy: state.busy ?? (refreshing ? { kind: 'refresh' } : null),
      catalog: Array.from(catalog.values(), ({ id, name }) => ({ id, name, reference: lmfpd.lookup(id) })),
    };
  }

  function publish() {
    try {
      if (!owns()) return;
      writeSummary({
        version: metadata.version, updatedAt: now(),
        results: monitor.snapshot().results.map(({ id, model, kind, status, checkedAt, samples }) =>
          ({ id, model, kind, status, checkedAt, samples })),
      });
      summaryError = undefined;
    } catch {
      summaryError = 'Unable to write the private status summary.';
    }
  }

  async function tick() {
    if (ticking || refreshing) return;
    ticking = true;
    try {
      const { busy, config } = monitor.snapshot();
      // Only use the display cache while scheduling is off.
      if (!busy && await loadCatalog(config.enabled) && owns() && !refreshing && !monitor.snapshot().busy) {
        await monitor.tick([...catalog.keys()]);
      }
    } catch {
      jobError = 'Scheduled checks could not finish.';
    } finally {
      ticking = false;
      publish();
    }
  }

  async function handle(request) {
    const { headers, method } = request;
    const from = headers.get('origin');
    const url = new URL(request.url);
    const { pathname } = url;
    if (headers.get('host') !== host || (from !== null && from !== 'null' && from !== origin)) {
      return Response.json({ error: 'Forbidden.' }, { status: 403, headers: secure });
    }
    // A sandbox can be hosted anywhere. Never put CORS headers on the document containing the token.
    if ((pathname === '/' || pathname === '/index.html') && (method === 'GET' || method === 'HEAD')) {
      return new Response(method === 'HEAD' ? null : page, { headers: pageHeaders });
    }
    const expected = routes.get(pathname);
    if (!expected) return Response.json({ error: 'Not found.' }, { status: 404, headers: secure });
    const cors = from === 'null' ? { 'Access-Control-Allow-Origin': 'null', Vary: 'Origin' } : {};
    const json = (value, status = 200) => Response.json(value, { status, headers: { ...secure, ...cors } });
    if (method === 'OPTIONS' && from === 'null' && headers.get('access-control-request-method') === expected) {
      return new Response(null, { status: 204, headers: {
        ...secure, ...cors, 'Access-Control-Allow-Methods': expected,
        'Access-Control-Allow-Headers': 'X-Verify-Page, Content-Type',
      } });
    }
    if (method !== expected) return json({ error: 'Method not allowed.' }, 405);
    const key = headers.get('x-verify-page') || '';
    if (!/^[0-9a-f]{64}$/.test(key) || !timingSafeEqual(Buffer.from(key), Buffer.from(token))) {
      return json({ error: 'Reload Model verification to renew this page.' }, 403);
    }
    try {
      if (pathname === '/api/evidence') {
        const runs = url.searchParams.getAll('run');
        const runId = Number(runs[0]);
        if (runs.length !== 1 || !/^[1-9]\d*$/.test(runs[0]) || !Number.isSafeInteger(runId)) {
          return json({ error: 'Invalid run ID.' }, 400);
        }
        const result = monitor.evidence(runId);
        return result === null ? json({ error: 'Run not found.' }, 404) : json(result);
      }
      if (method === 'GET') {
        if (catalogTime === null && loading) await loading;
        return json(snapshot());
      }
      if (headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return json({ error: 'Expected JSON.' }, 415);
      }
      let body;
      try {
        const raw = await request.arrayBuffer();
        if (raw.byteLength > bodyLimit) return json({ error: 'Request too large.' }, 413);
        body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
      } catch {
        return json({ error: 'Invalid JSON.' }, 400);
      }
      if (!owns()) return json({ error: 'Gateway unavailable.' }, 503);
      if (pathname === '/api/refresh') {
        if (!fields(body, [])) return json({ error: 'Expected an empty object.' }, 400);
        if (refreshing || monitor.snapshot().busy) return json({ error: 'A task is already running.' }, 409);
        refreshing = true;
        try {
          const [models, engine] = await Promise.allSettled([loadCatalog(true), lmfpd.update()]);
          if (!models.value) return json({ error: catalogError ?? 'Gateway unavailable.' }, 503);
          if (engine.status === 'rejected') return json({ error: lmfpd.state().error }, 503);
          jobError = undefined;
          return json({ ok: true });
        } finally {
          refreshing = false;
        }
      }
      const configuring = pathname === '/api/config';
      if (configuring && !validConfig(body)) return json({ error: 'Invalid schedule.' }, 400);
      const { busy, config } = monitor.snapshot();
      if (refreshing || busy) return json({ error: 'A task is already running.' }, 409);
      const saved = new Set(config.excluded);
      const disabling = configuring && !body.enabled && body.excluded.every(id => saved.has(id));
      const ready = disabling || await loadCatalog(true);
      if (!owns()) return json({ error: 'Gateway unavailable.' }, 503);
      if (!ready) return json({ error: catalogError }, 503);
      if (refreshing || monitor.snapshot().busy) return json({ error: 'A task is already running.' }, 409);
      if (configuring) {
        if (body.excluded.some(id => !catalog.has(id) && !saved.has(id))) return json({ error: 'Unknown exclusion.' }, 400);
        monitor.configure(body);
        return json({ ok: true });
      }
      if (!fields(body, ['id']) || !catalog.has(body.id)) return json({ error: 'Invalid check or target.' }, 400);
      if (!lmfpd.lookup(body.id)) return json({ error: 'lmfpd has no reference for this route.' }, 400);
      jobError = undefined;
      monitor.run(body).catch(() => { jobError = 'The requested check could not finish.'; }).finally(publish);
      return json({ ok: true }, 202);
    } catch {
      return json({ error: 'Model Verify could not complete this request.' }, 503);
    }
  }

  return { handle, tick, close: () => monitor.close() };
}

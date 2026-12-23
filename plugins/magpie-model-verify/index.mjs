import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { isAbsolute, join } from 'node:path';
import metadata from './package.json' with { type: 'json' };
import { bodyLimit, createService, port } from './src/server.mjs';

// Magpie writes gateway.json after binding. A CLI listing plugins can start a separate Bun host.
export function gatewayURL(record, parent = process.ppid) {
  if (!record || !Number.isSafeInteger(parent) || parent < 1 || record.pid !== parent
      || (record.host && record.host !== hostname()) || typeof record.addr !== 'string') return null;
  const address = /^(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::\]|\[::1\])?:(\d{1,5})$/.exec(record.addr);
  if (!address || +address[2] < 1 || +address[2] > 65535 || +address[2] === port) return null;
  return `http://${address[1] === '[::1]' ? '[::1]' : '127.0.0.1'}:${+address[2]}`;
}

function discover(root) {
  try {
    return gatewayURL(JSON.parse(readFileSync(join(root, 'gateway.json'), 'utf8')));
  } catch {
    return null;
  }
}

async function bootstrap(root, baseURL, owns) {
  const directory = join(root, 'model-verify-data');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory()) throw new Error('Invalid private state directory');
  if (process.getuid) chmodSync(directory, 0o700);
  const [{ createMonitor }, { createGateway }, { createLmfpd }, html] = await Promise.all([
    import('./src/monitor.mjs'), import('./src/gateway.mjs'), import('./src/lmfpd.mjs'),
    Bun.file(new URL('./web/index.html', import.meta.url)).text(),
  ]);
  const lmfpd = createLmfpd({ directory });
  // The page works during the first install. Its state shows a failure.
  lmfpd.update().catch(() => console.error('Model Verify could not update lmfpd.'));
  return createService({
    directory, gateway: createGateway({ baseURL }), lmfpd, createMonitor, html, owns,
    writeSummary(summary) {
      const temp = join(directory, `.summary-${crypto.randomUUID()}.tmp`);
      try {
        writeFileSync(temp, JSON.stringify(summary), { flag: 'wx', mode: 0o600 });
        renameSync(temp, join(directory, 'summary.json'));
      } catch (error) {
        if (error.code !== 'EEXIST') rmSync(temp, { force: true });
        throw error;
      }
    },
  });
}

function listen(fetch) {
  return Bun.serve({
    hostname: '127.0.0.1', port, reusePort: false, maxRequestBodySize: bodyLimit, fetch,
    error() { return Response.json({ error: 'Service unavailable.' }, { status: 503 }); },
  });
}

export function startHost(root, { read = discover, bind = listen, load = bootstrap, delay = setTimeout } = {}) {
  let timer, server, service, stopped = false;
  function release() {
    server?.stop(true);
    server = undefined;
    try { service?.close(); }
    catch { console.error('Model verification could not close the monitor.'); }
    service = undefined;
  }
  function stop() {
    stopped = true;
    clearTimeout(timer);
    release();
  }
  function schedule(fn, ms) {
    timer = delay(fn, ms);
    timer.unref();
  }
  async function start() {
    const baseURL = read(root);
    if (!baseURL) return schedule(start, 2000);
    try {
      // The previous host may still be draining calls. Acquire the port before opening the database.
      server = bind(request => service ? service.handle(request) : new Response(
        '<!doctype html><meta http-equiv="refresh" content="2"><p>Starting model verification…</p>',
        { status: 503, headers: { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' } },
      ));
      server.unref();
      const owner = server;
      const owns = () => server === owner && read(root) === baseURL;
      service = await load(root, baseURL, owns);
      function poll() {
        if (!owns()) {
          release();
          if (!stopped) schedule(start, 2000);
          return;
        }
        schedule(poll, 60_000);
        void service.tick().catch(() => console.error('Model Verify could not schedule a check.'));
      }
      poll();
    } catch (error) {
      if (!server && error?.code === 'EADDRINUSE') return schedule(start, 1000);
      stop();
      console.error('Model Verify could not start. Check the plugin files and private state directory.');
    }
  }
  schedule(start, 0);
  return stop;
}

let running;
export default {
  id: metadata.name,
  async server(input) {
    if (typeof input?.directory === 'string' && isAbsolute(input.directory)) running ??= startHost(input.directory);
    return {};
  },
};

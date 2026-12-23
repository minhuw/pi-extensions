import { Database } from 'bun:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { concrete, RejectedReply, validTokenCounts } from './gateway.mjs';
import { maxCalls, ProbeFailure } from './lmfpd.mjs';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const RECHECK_AFTER = DAY;
// A result expires only after a missed daily check, not at the moment the next one is due.
const STALE_AFTER = 2 * DAY;
// Older databases also hold runs of the kinds check, deep and reference.
const KIND = 'lmfpd';
const terminal = id => id.split('/').at(-1);
// Evidence of older kinds has another shape.
const confidence = `CASE kind WHEN '${KIND}' THEN json_extract(evidence, '$.probability') END AS confidence`;

function validated(config) {
  if (!config || Object.keys(config).length !== 3 || typeof config.enabled !== 'boolean' ||
      !Number.isInteger(config.dailyLimit) || config.dailyLimit < 0 || config.dailyLimit > 10000 ||
      !Array.isArray(config.excluded) || new Set(config.excluded).size !== config.excluded.length ||
      ![...config.excluded].every(concrete)) throw new Error('Invalid monitor configuration');
  return { enabled: config.enabled, dailyLimit: config.dailyLimit, excluded: [...config.excluded] };
}

export function createMonitor({ directory, gateway, lmfpd, now = Date.now }) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, 'monitor.sqlite');
  const db = new Database(file, { create: true });
  chmodSync(file, 0o600);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS actions (
      seq INTEGER PRIMARY KEY, id TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL,
      status TEXT DEFAULT 'error', detail TEXT DEFAULT 'Interrupted before completion.',
      source TEXT DEFAULT '', closest TEXT, samples INTEGER DEFAULT 0, evidence TEXT
    );
    CREATE INDEX IF NOT EXISTS rounds ON actions(kind, id, at);
    CREATE TABLE IF NOT EXISTS attempts (
      seq INTEGER PRIMARY KEY, action INTEGER REFERENCES actions(seq) ON DELETE CASCADE,
      at INTEGER NOT NULL, input INTEGER DEFAULT 0, output INTEGER DEFAULT 0,
      verified INTEGER, served TEXT
    );
    CREATE INDEX IF NOT EXISTS by_action ON attempts(action);
    CREATE INDEX IF NOT EXISTS by_time ON attempts(at);
  `);
  // The former 'config' key authorized short 16-token calls. It never enables these checks.
  const saved = db.query("SELECT value FROM settings WHERE key='schedule'").get();
  let config = saved ? validated(JSON.parse(saved.value)) : { enabled: false, excluded: [], dailyLimit: 100 };
  let busy = null, active = 0;
  const closing = new AbortController();
  const { signal } = closing;

  function configure(value) {
    const next = validated(value);
    db.query("INSERT OR REPLACE INTO settings VALUES ('schedule', ?)").run(JSON.stringify(next));
    config = next;
  }

  function usage(at) {
    const start = Math.floor(at / DAY) * DAY;
    return db.query(`SELECT count(*) calls, coalesce(sum(input),0) input, coalesce(sum(output),0) output
                     FROM attempts WHERE at >= ? AND at < ?`).get(start, start + DAY);
  }

  function snapshot() {
    const at = now();
    // Keep a fresh mismatch visible until a decisive retest or expiry.
    // History still includes every unsuccessful retest.
    const rows = db.query(`SELECT seq AS runId, id, kind, status, detail, source, closest, samples, at AS checkedAt, ${confidence}
      FROM actions WHERE seq IN (
        SELECT max(seq) FROM actions WHERE kind!='reference' AND seq!=? GROUP BY id
        UNION SELECT max(seq) FROM actions WHERE kind IN ('deep', 'lmfpd') AND status IN ('consistent','mismatch')
          AND at>? GROUP BY id
      ) ORDER BY seq DESC`).all(active, at - STALE_AFTER);
    const latest = new Map();
    for (const row of rows) {
      if (latest.has(row.id) && row.status !== 'mismatch') continue;
      if (row.checkedAt <= at - STALE_AFTER) row.status = 'stale';
      latest.set(row.id, { ...row, model: terminal(row.id) });
    }
    const history = db.query(`SELECT a.seq AS runId, id, kind, a.at, status, detail, confidence, count(t.seq) AS calls,
        coalesce(sum(input),0) input, coalesce(sum(output),0) output
      FROM (SELECT seq, id, kind, at, status, detail, ${confidence} FROM actions WHERE seq!=? ORDER BY seq DESC LIMIT 100) a
      LEFT JOIN attempts t ON t.action=a.seq GROUP BY a.seq ORDER BY a.seq DESC`).all(active);
    return {
      config: structuredClone(config), busy: busy && { ...busy }, results: [...latest.values()],
      history, usage: usage(at),
    };
  }

  function evidence(runId) {
    if (!Number.isSafeInteger(runId) || runId <= 0 || runId === active) return null;
    const run = db.query(`SELECT seq AS runId, id, kind, status, at, detail, source, closest, samples, evidence
                          FROM actions WHERE seq=?`).get(runId);
    if (!run) return null;
    const attempts = db.query(`SELECT at, input, output, verified, served FROM attempts
                               WHERE action=? ORDER BY seq`).all(runId).map(({ verified, served, ...usage }) => {
      if (verified !== 1) return usage;
      return { ...usage, verified: true, ...(served && { served }) };
    });
    // Evidence of older kinds has another shape and no longer has a reader.
    return { ...run, attempts, evidence: run.kind === KIND ? JSON.parse(run.evidence) : null };
  }

  async function request({ prompt, reasoningEffort }, automatic) {
    const at = now();
    if (signal.aborted || (automatic && (!config.enabled || config.excluded.includes(busy.id) || usage(at).calls >= config.dailyLimit))) {
      throw new ProbeFailure('Monitoring stopped or daily limit reached.');
    }
    // Charge at dispatch, including timeouts, lost replies and interrupted runs.
    const { lastInsertRowid } = db.query('INSERT INTO attempts(action, at) VALUES (?, ?)').run(active, at);
    function recordUsage(counts, verified = false) {
      if (!validTokenCounts(counts?.input, counts?.output)) throw new ProbeFailure('Invalid token counts.');
      const served = verified && typeof counts.served === 'string' &&
        (/^[a-z0-9][a-z0-9._:/+-]{0,255}$/i.test(counts.served) || concrete(counts.served)) ? counts.served : null;
      db.query('UPDATE attempts SET input=?, output=?, verified=?, served=? WHERE seq=?')
        .run(counts.input, counts.output, verified ? 1 : null, served, lastInsertRowid);
    }
    let reply;
    try {
      reply = await gateway.ask({ id: busy.id, prompt, reasoningEffort, signal });
    } catch (error) {
      if (!(error instanceof RejectedReply)) throw new ProbeFailure('Gateway request failed.');
      if (error.usage) recordUsage(error.usage);
      if (error.reason === 'length') throw new ProbeFailure('Reply truncated at the output token limit.');
      if (error.reason === 'route') throw new ProbeFailure('Gateway route could not be verified.');
      throw new ProbeFailure('Incomplete or invalid gateway reply.');
    }
    const verified = reply?.route === busy.id && typeof reply.text === 'string';
    recordUsage(reply, verified);
    if (!verified) throw new ProbeFailure('Unverified gateway reply.');
    busy.replies++;
    return reply;
  }

  // A failed update stays visible in lmfpd.state(). The previous install remains usable.
  async function refresh() {
    const { checkedAt } = lmfpd.state();
    if (checkedAt === null || checkedAt <= now() - HOUR) await lmfpd.update().catch(() => {});
  }

  async function execute(id, automatic) {
    busy = { kind: KIND, id, replies: 0 };
    active = db.query('INSERT INTO actions(id, kind, at) VALUES (?, ?, ?)').run(id, KIND, now()).lastInsertRowid;
    let result;
    try {
      await refresh();
      result = await lmfpd.run({ id, signal, ask: options => request(options, automatic) });
    } catch (error) {
      if (!(error instanceof ProbeFailure)) throw error;
      result = { status: 'error', detail: error.message };
    }
    const { status, detail, closest = null, samples = 0, evidence = null } = result;
    db.query('UPDATE actions SET at=?, status=?, detail=?, closest=?, samples=?, evidence=? WHERE seq=?')
      .run(now(), status, detail, closest, samples, evidence && JSON.stringify(evidence), active);
  }

  function release() {
    active = 0;
    busy = null;
    if (signal.aborted) db.close();
  }

  async function run({ id }) {
    if (signal.aborted || busy) throw new Error('Monitor is busy or closed');
    if (!concrete(id) || !lmfpd.lookup(id)) throw new Error('Invalid monitoring action');
    try {
      await execute(id, false);
    } finally {
      release();
    }
  }

  async function tick(selected) {
    if (signal.aborted || busy || !config.enabled || !Array.isArray(selected)) return;
    const last = db.query('SELECT max(at) AS at FROM actions WHERE kind=? AND id=?');
    const due = [...new Set(selected)].filter(id => concrete(id) && !config.excluded.includes(id))
      .map(id => ({ id, at: last.get(KIND, id).at ?? -Infinity }))
      .filter(item => item.at <= now() - RECHECK_AFTER).sort((a, b) => a.at - b.at);
    const affordable = () => usage(now()).calls + maxCalls <= config.dailyLimit;
    if (!due.length || !affordable()) return;
    // No route is being checked yet, and the due ones may all lack a reference.
    busy = { kind: 'refresh' };
    try {
      // A new release can add the reference that a waiting route lacks.
      await refresh();
      for (const { id } of due) {
        if (signal.aborted || !config.enabled || !affordable()) break;
        if (config.excluded.includes(id) || !lmfpd.lookup(id)) continue;
        await execute(id, true);
      }
    } finally {
      release();
    }
  }

  function close() {
    if (signal.aborted) return;
    closing.abort();
    if (!busy) db.close();
  }

  return { snapshot, evidence, configure, run, tick, close };
}

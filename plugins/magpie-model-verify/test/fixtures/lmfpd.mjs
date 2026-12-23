import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const read = name => Bun.file(new URL(name, import.meta.url)).json();
// Three real Opus 5.5 replies, and the real report on them without the texts and the lower ranks.
export const replies = await read('./replies.json');
export const report = await read('./report.json');

const model = (id, efforts, sources = { 'openrouter/test': 36 }) => ({
  id, display_name: id.toUpperCase(), sources, reference_efforts: efforts.map(effort => ({ effort, count: 36 })),
});
export const models = [
  model('claude-opus-5.5', ['low'], { 'openrouter/anthropic': 36 }), model('grok-4.7', ['low']),
  model('claude-sonnet-5', ['default', 'none', null]), model('claude-sonnet-4.6', [null]),
  model('gpt-6.2-sol', ['max', 'xhigh', 'medium']), model('swe-2.1', ['Max']), model('qwen3.8-max-0902', ['minimal', 'low']),
];

// Writes what bun add leaves behind.
export function install(home, { version = '0.0.1', bank = { built_at: '2026-12-22T07:32:45.044Z', models }, cli = '' } = {}) {
  const root = join(home, 'node_modules', 'lmfpd');
  for (const name of ['bin', 'data']) mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version, type: 'module' }));
  writeFileSync(join(root, 'data', 'unified_bank.json'), JSON.stringify(bank));
  writeFileSync(join(root, 'bin', 'fpd.js'), cli);
  return { code: 0, stdout: '', stderr: '' };
}

export const flag = (args, name) => args[args.indexOf(name) + 1];

export function post(args, key, change = {}) {
  return fetch(`${flag(args, '-b')}/chat/completions`, {
    method: 'POST', proxy: false, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: flag(args, '-m'), messages: [{ role: 'user', content: 'PRIVATE PROMPT' }], stream: false, ...change }),
  });
}

// Stands in for the CLI: three parallel samples with one retry each, then a report.
export async function detect(args, { env }) {
  const samples = await Promise.all([1, 2, 3].map(async () => {
    let response;
    for (let i = 0; i < 2 && !response?.ok; i++) response = await post(args, env.API_KEY);
    const { error } = await response.json();
    return error ? { state: 'failed', count: 0, expectedCount: 300, error: `HTTP ${response.status}: ${error.message}` }
      : { state: 'complete', count: 300, expectedCount: 300, text: 'PRIVATE REPLY' };
  }));
  const [round] = report.rounds;
  const result = samples.some(sample => sample.error)
    ? { samples, error: 'No valid samples. This round cannot be scored.' } : { ...round, samples };
  return { code: result.error ? 1 : 0, stdout: JSON.stringify({ ...report, rounds: [result] }), stderr: '' };
}

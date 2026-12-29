// test/mcp-skills-topics.test.mjs — the read tools for skills and Topics, called on the running MCP
// server against a provider served here: the request each one sends, and what it answers.
// jgwill/miadi-orchestration-kit#400

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import test, { after, before } from 'node:test';

const SERVER = fileURLToPath(new URL('../dist/mcp/server.js', import.meta.url));
let provider, proc, seen = [], waiting = new Map(), id = 0;

function rpc(method, params) {
  return new Promise((resolve, reject) => {
    const n = ++id;
    const timer = setTimeout(() => reject(new Error(`${method} did not answer`)), 15000);
    waiting.set(n, (msg) => { clearTimeout(timer); resolve(msg.result ?? msg); });
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method, params })}\n`);
  });
}

/** Call a tool; returns its text, whether it is an error, and the request the provider saw. */
async function call(name, args = {}) {
  seen = [];
  const result = await rpc('tools/call', { name, arguments: args });
  return { text: result.content[0].text, isError: result.isError === true, request: seen.at(-1) };
}

before(async () => {
  provider = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://provider');
    seen.push({ method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams) });
    response.setHeader('content-type', 'application/json');
    if (url.pathname.endsWith('/unpromoted')) { response.statusCode = 404; return response.end('{"message":"not found"}'); }
    const data = url.pathname === '/api/public/skills'
      ? [{ name: 'refund-rules', latestVersion: 3, productionVersion: 2, tags: [], description: 'Decide refunds.' }]
      : [];
    response.end(JSON.stringify({ data, meta: { totalItems: data.length } }));
  });
  await new Promise((done) => provider.listen(0, '127.0.0.1', done));
  proc = spawn(process.execPath, [SERVER], {
    cwd: tmpdir(),
    stdio: ['pipe', 'pipe', 'ignore'],
    env: {
      PATH: process.env.PATH, HOME: tmpdir(),
      LANGFUSE_PUBLIC_KEY: 'pk-test', LANGFUSE_SECRET_KEY: 'sk-test',
      LANGFUSE_BASE_URL: `http://127.0.0.1:${provider.address().port}`,
    },
  });
  let buffer = '';
  proc.stdout.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines.filter(Boolean)) {
      const msg = JSON.parse(line);
      waiting.get(msg.id)?.(msg);
      waiting.delete(msg.id);
    }
  });
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
});
after(() => { proc.kill(); provider.close(); });

test('skills: the list is a table or JSON, and get passes the label, the version and the content flag', async () => {
  const table = await call('coaia_fuse_skills_list', { search: 'refund', limit: 5 });
  assert.deepEqual(table.request, { method: 'GET', path: '/api/public/skills', query: { search: 'refund', limit: '5' } });
  assert.match(table.text, /refund-rules +3 +2 /);
  assert.equal(JSON.parse((await call('coaia_fuse_skills_list', { json_output: true })).text).data[0].latestVersion, 3);

  const one = await call('coaia_fuse_skills_get', { name: 'refund-rules', label: 'latest', include_content: true });
  assert.deepEqual(one.request, { method: 'GET', path: '/api/public/skills/refund-rules', query: { label: 'latest', includeContent: 'true' } });
  assert.deepEqual((await call('coaia_fuse_skills_get', { name: 'refund-rules', version: 2 })).request.query, { version: '2' });
});

test('skills: a skill with no production version answers an error that says to ask for latest', async () => {
  const answer = await call('coaia_fuse_skills_get', { name: 'unpromoted' });
  assert.equal(answer.isError, true);
  assert.match(answer.text, /--label latest|label latest/);
});

test('topics: each tool sends the provider\'s own names for its arguments', async () => {
  const base = '/api/public/unstable';
  const scope = { from: '2026-12-01T00:00:00Z', map_kind: 'live', facet_name: 'Issues' };
  const sent = { fromTimestamp: '2026-12-01T00:00:00Z', mapKind: 'live', facetName: 'Issues' };
  for (const [name, args, path, query] of [
    ['maps', { kind: 'snapshot', limit: 10 }, '/topic-maps', { kind: 'snapshot', limit: '10' }],
    ['maps', { map_id: 'live_1' }, '/topic-maps/live_1', {}],
    ['facets', { active: false }, '/topic-facets', { active: 'false' }],
    ['list', { ...scope, order_by: 'traceCount.desc' }, '/topics', { ...sent, orderBy: 'traceCount.desc' }],
    ['get', { stable_id: 't 1', map_id: 'live_1' }, '/topics/t%201', { mapId: 'live_1' }],
    ['summaries', { ...scope, trace_id: 'tr', assignment_status: 'outlier', truncate_summaries: true }, '/topic-summaries',
      { ...sent, traceId: 'tr', assignmentStatus: 'outlier', truncateSummaries: 'true' }],
    ['assignments', { ...scope, topic_stable_id: 't1', status: 'assigned', cursor: 'c' }, '/topic-assignments',
      { ...sent, topicStableId: 't1', status: 'assigned', cursor: 'c' }],
  ]) {
    const answer = await call(`coaia_fuse_topics_${name}`, args);
    assert.equal(answer.isError, false, `${name}: ${answer.text}`);
    assert.deepEqual(answer.request, { method: 'GET', path: `${base}${path}`, query }, name);
  }
});

test('no tool writes a skill: publishing stays in the CLI', async () => {
  const { tools } = await rpc('tools/list', {});
  const names = tools.map((tool) => tool.name).filter((name) => /skills|topics/.test(name));
  assert.equal(names.length, 8);
  assert.deepEqual(names.filter((name) => /push|label|pull|create|delete/.test(name)), []);
});

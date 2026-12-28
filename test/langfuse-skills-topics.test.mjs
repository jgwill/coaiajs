// test/langfuse-skills-topics.test.mjs — coaia fuse skills and coaia fuse topics
// against a stubbed provider: the requests sent, the folder checks made before
// sending, and what a pull writes to disk. jgwill/coaiajs#17

import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  getSkill, getTopic, listSkills, listTopicAssignments, listTopicFacets, listTopicMaps,
  listTopicSummaries, listTopics, getTopicMap, pullSkill, pushSkill, readSkillFolder,
  resetClient, setSkillLabels, skillFileHash, formatSkillsTable, formatTopicsTable,
} from '../dist/src/langfuse/index.js';
import { buildProgram } from '../dist/src/cli.js';

const SKILL_MD = '---\nname: refund-rules\ndescription: Decide refunds.\n---\nRefund within 30 days.\n';

/** Replace fetch with a router; returns the requests seen. */
async function withProvider(routes, fn) {
  const original = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const body = init.body ? JSON.parse(init.body) : undefined;
    const req = { method: init.method ?? 'GET', path: u.pathname, query: Object.fromEntries(u.searchParams), body };
    seen.push(req);
    const answer = routes(req);
    if (!answer) return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
    return new Response(JSON.stringify(answer.body ?? answer), {
      status: answer.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    resetClient();
    await fn(seen);
  } finally {
    globalThis.fetch = original;
    resetClient();
  }
  return seen;
}

function skillDir(files = { 'SKILL.md': SKILL_MD }) {
  const dir = mkdtempSync(join(tmpdir(), 'coaia-skill-'));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

const manifest = (files) => Object.entries(files).map(([path, content]) => ({
  path, sha256Hash: skillFileHash(content), contentLength: Buffer.byteLength(content),
}));

test('skills list and get build the provider query; a label and a version together are refused', async () => {
  const seen = await withProvider(() => ({ data: [], meta: {} }), async () => {
    await listSkills({ tag: 'ops', limit: 5 });
    await getSkill('refund-rules');
    await getSkill('refund-rules', { label: 'staging', includeContent: true });
    await getSkill('refund-rules', { version: 2 });
    await assert.rejects(getSkill('refund-rules', { label: 'staging', version: 2 }), /not both/);
  });
  assert.deepEqual(seen.map((r) => [r.path, r.query]), [
    ['/api/public/skills', { tag: 'ops', limit: '5' }],
    ['/api/public/skills/refund-rules', {}],
    ['/api/public/skills/refund-rules', { label: 'staging', includeContent: 'true' }],
    ['/api/public/skills/refund-rules', { version: '2' }],
  ]);
});

test('a skill with no production version names the way to reach it', async () => {
  await withProvider(() => null, async () => {
    await assert.rejects(getSkill('refund-rules'), /--label latest or --version/);
    await assert.rejects(getSkill('refund-rules', { label: 'staging' }), (e) => !/--label latest/.test(e.message));
  });
});

test('label replaces the labels of one version', async () => {
  const seen = await withProvider(() => ({ name: 'refund-rules', version: 3, labels: ['production', 'latest'], files: [] }), async () => {
    await setSkillLabels('refund-rules', 3, ['production']);
    await assert.rejects(setSkillLabels('refund-rules', 0, ['production']), /positive integer/);
  });
  assert.deepEqual(seen, [{
    method: 'PATCH', path: '/api/public/skills/refund-rules/versions/3', query: {}, body: { labels: ['production'] },
  }]);
});

test('a skill folder is read with the checks the provider makes', () => {
  const ok = skillDir({ 'SKILL.md': SKILL_MD, 'references/policy.md': '# Policy\n', '.env': 'SECRET=1', 'node_modules/x/a.js': '1' });
  const folder = readSkillFolder(ok);
  assert.equal(folder.name, 'refund-rules');
  assert.deepEqual(folder.files.map((f) => f.path), ['SKILL.md', 'references/policy.md']);
  rmSync(ok, { recursive: true });

  const none = skillDir({ 'README.md': 'x' });
  assert.throws(() => readSkillFolder(none), /no root SKILL\.md/);
  rmSync(none, { recursive: true });

  const slash = skillDir({ 'SKILL.md': '---\nname: u/jgi/refund\ndescription: d\n---\n' });
  assert.throws(() => readSkillFolder(slash), /no slash/);
  rmSync(slash, { recursive: true });

  const nodesc = skillDir({ 'SKILL.md': '---\nname: refund\n---\n' });
  assert.throws(() => readSkillFolder(nodesc), /description/);
  rmSync(nodesc, { recursive: true });

  const binary = skillDir({ 'SKILL.md': SKILL_MD, 'logo.png': 'png', 'run': '#!/bin/sh' });
  assert.throws(() => readSkillFolder(binary), /logo\.png cannot be stored/);
  assert.deepEqual(readSkillFolder(binary, { skipUnsupported: true }).skipped, ['logo.png', 'run']);
  rmSync(binary, { recursive: true });
});

test('push sends every file as a new version, then moves the labels asked for', async () => {
  const dir = skillDir({ 'SKILL.md': SKILL_MD, 'references/policy.md': '# Policy\n' });
  const seen = await withProvider((r) => {
    if (r.method === 'GET') return { status: 404, body: { message: 'Skill version not found' } };
    if (r.method === 'POST') return { name: 'refund-rules', version: 4, labels: ['latest'], files: [] };
    return { name: 'refund-rules', version: 4, labels: ['production', 'latest'], files: [] };
  }, async () => {
    const result = JSON.parse(await pushSkill(dir, { labels: ['production'], commitMessage: 'first' }));
    assert.equal(result.created, true);
    assert.equal(result.version, 4);
    assert.deepEqual(result.labels, ['production', 'latest']);
  });
  assert.deepEqual(seen.map((r) => `${r.method} ${r.path}`), [
    'GET /api/public/skills/refund-rules',
    'POST /api/public/skills',
    'PATCH /api/public/skills/refund-rules/versions/4',
  ]);
  assert.deepEqual(seen[0].query, { label: 'latest' });
  assert.deepEqual(seen[1].body, {
    files: [{ path: 'SKILL.md', content: SKILL_MD }, { path: 'references/policy.md', content: '# Policy\n' }],
    commitMessage: 'first',
  });
  assert.deepEqual(seen[2].body, { labels: ['production'] });
  rmSync(dir, { recursive: true });
});

test('push of an unchanged folder reuses the latest version and keeps its labels', async () => {
  const files = { 'SKILL.md': SKILL_MD };
  const dir = skillDir(files);
  const seen = await withProvider((r) => {
    if (r.method === 'GET') return { name: 'refund-rules', version: 2, labels: ['staging', 'latest'], files: manifest(files) };
    return { name: 'refund-rules', version: 2, labels: ['staging', 'production', 'latest'], files: [] };
  }, async () => {
    const result = JSON.parse(await pushSkill(dir, { labels: ['production'] }));
    assert.equal(result.created, false);
    assert.equal(result.version, 2);
  });
  assert.deepEqual(seen.map((r) => r.method), ['GET', 'PATCH']);
  assert.deepEqual(seen[1].body, { labels: ['staging', 'production'] });

  const dry = await withProvider(() => null, async () => {
    assert.equal(JSON.parse(await pushSkill(dir, { dryRun: true })).dryRun, true);
  });
  assert.equal(dry.length, 0, 'a dry run sends nothing');
  rmSync(dir, { recursive: true });
});

test('pull writes the version into <dir>/<name>, fetching content it was not given', async () => {
  const files = { 'SKILL.md': SKILL_MD, 'scripts/check.sh': 'echo ok\n' };
  const parent = mkdtempSync(join(tmpdir(), 'coaia-pull-'));
  const seen = await withProvider((r) => {
    if (r.path === '/api/public/skills/files/content') {
      return { data: [{ sha256Hash: skillFileHash(files['scripts/check.sh']), content: files['scripts/check.sh'] }] };
    }
    const m = manifest(files);
    m[0].content = SKILL_MD;
    return { name: 'refund-rules', version: 5, labels: ['production'], files: m };
  }, async () => {
    const result = JSON.parse(await pullSkill('refund-rules', { dir: parent }));
    assert.deepEqual(result.files, ['SKILL.md', 'scripts/check.sh']);
    await assert.rejects(pullSkill('refund-rules', { dir: parent }), /already holds files/);
    await pullSkill('refund-rules', { dir: parent, force: true });
  });
  assert.equal(readFileSync(join(parent, 'refund-rules', 'scripts/check.sh'), 'utf8'), 'echo ok\n');
  assert.deepEqual(seen[0].query, { includeContent: 'true' });
  assert.deepEqual(seen[1].query, { sha256Hashes: skillFileHash(files['scripts/check.sh']) });
  rmSync(parent, { recursive: true });
});

test('pull refuses a path that leaves the folder and content that does not match its hash', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'coaia-pull-'));
  await withProvider(() => ({
    name: 'refund-rules', version: 1, labels: [],
    files: [{ path: '../outside.md', sha256Hash: skillFileHash('x'), content: 'x' }],
  }), async () => {
    await assert.rejects(pullSkill('refund-rules', { dir: parent }), /leave the skill folder/);
  });
  assert.equal(existsSync(join(parent, 'outside.md')), false);
  await withProvider(() => ({
    name: 'refund-rules', version: 1, labels: [],
    files: [{ path: 'SKILL.md', sha256Hash: skillFileHash('other'), content: SKILL_MD }],
  }), async () => {
    await assert.rejects(pullSkill('refund-rules', { dir: parent }), /does not match its hash/);
  });
  rmSync(parent, { recursive: true });
});

test('topic reads go to the unstable endpoints with the provider parameter names', async () => {
  const seen = await withProvider(() => ({ data: [], facets: [], meta: {} }), async () => {
    await listTopicMaps({ kind: 'snapshot', limit: 10 });
    await getTopicMap('live_abc');
    await listTopicFacets({ active: false });
    await listTopics({ from: '2026-12-01T00:00:00Z', mapKind: 'live', facetName: 'Issues' });
    await getTopic('tp_1', { mapId: 'live_abc', facetName: 'Issues' });
    await listTopicSummaries({ traceId: 't1', state: 'complete', truncateSummaries: true });
    await listTopicAssignments({ topicStableId: 'tp_1', status: 'assigned', cursor: 'c2' });
  });
  assert.deepEqual(seen.map((r) => [r.method, r.path, r.query]), [
    ['GET', '/api/public/unstable/topic-maps', { kind: 'snapshot', limit: '10' }],
    ['GET', '/api/public/unstable/topic-maps/live_abc', {}],
    ['GET', '/api/public/unstable/topic-facets', { active: 'false' }],
    ['GET', '/api/public/unstable/topics', { fromTimestamp: '2026-12-01T00:00:00Z', mapKind: 'live', facetName: 'Issues' }],
    ['GET', '/api/public/unstable/topics/tp_1', { mapId: 'live_abc' }],
    ['GET', '/api/public/unstable/topic-summaries', { traceId: 't1', state: 'complete', truncateSummaries: 'true' }],
    ['GET', '/api/public/unstable/topic-assignments', { topicStableId: 'tp_1', status: 'assigned', cursor: 'c2' }],
  ]);
});

test('the tables name skills and topics, and say when there are none', () => {
  assert.equal(formatSkillsTable({ data: [] }), '(no skills)');
  assert.match(formatSkillsTable({ data: [{ name: 'refund-rules', latestVersion: 3, productionVersion: null, tags: [], description: 'd' }] }), /refund-rules\s+3\s+-/);
  assert.equal(formatTopicsTable({ data: [] }), '(no topics)');
  assert.match(
    formatTopicsTable({ data: [{ traceCount: 12, facet: { name: 'Issues' }, name: 'Timeouts', stableId: 'tp_1', mapName: 'Eng' }] }),
    /12\s+Issues\s+Timeouts\s+tp_1\s+Eng/,
  );
});

test('coaia fuse exposes skills and topics, and topics only reads', () => {
  const fuse = buildProgram().commands.find((c) => c.name() === 'fuse');
  const sub = (name) => fuse.commands.find((c) => c.name() === name).commands.map((c) => c.name()).filter((n) => n !== 'help');
  assert.deepEqual(sub('skills'), ['list', 'get', 'pull', 'push', 'label']);
  assert.deepEqual(sub('topics'), ['maps', 'map', 'facets', 'list', 'get', 'summaries', 'assignments']);
});

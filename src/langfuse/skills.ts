// coaiajs/src/langfuse/skills.ts — Skill management over /api/public/skills
//
// A skill is a folder with a root SKILL.md whose frontmatter names it. Each push
// sends every file of the folder as one new immutable version; labels such as
// `production` are moved separately. The provider reads the skill's name and
// description from the frontmatter, so the name is never passed on its own.
//
// The limits checked before sending are the ones the provider states for skill
// management (https://langfuse.com/docs/skill-management/overview#limits). A
// folder that breaks one is refused here, naming the file, instead of being
// half-sent and refused there.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { getClient } from './client.js';

export const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SKILL_LIMITS = {
  nameLength: 64,
  descriptionLength: 1024,
  files: 200,
  totalBytes: 1_000_000,
  pathLength: 512,
  hashesPerRequest: 50,
} as const;

/** File extensions the provider accepts in a skill version, compared without case. */
export const SKILL_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.md', '.markdown', '.mdx', '.txt', '.rst', '.adoc', '.json', '.jsonc', '.jsonl', '.ndjson',
  '.yaml', '.yml', '.toml', '.xml', '.csv', '.tsv', '.ini', '.cfg', '.conf', '.properties',
  '.log', '.html', '.htm', '.css', '.scss', '.sass', '.less', '.js', '.jsx', '.mjs',
  '.cjs', '.ts', '.tsx', '.py', '.pyi', '.sh', '.bash', '.zsh', '.fish', '.ps1',
  '.rb', '.go', '.rs', '.java', '.c', '.h', '.cc', '.cpp', '.hpp', '.cs',
  '.swift', '.kt', '.kts', '.lua', '.r', '.pl', '.php', '.sql', '.graphql', '.gql',
  '.tex',
]);

/** Folders never read into a skill version. */
const SKIPPED_DIRS = new Set(['.git', 'node_modules', '__pycache__']);

export interface SkillListFilters {
  name?: string;
  search?: string;
  tag?: string;
  page?: number;
  limit?: number;
}

export interface SkillSelector {
  version?: number;
  label?: string;
  includeContent?: boolean;
}

export interface SkillFileInput {
  path: string;
  content: string;
}

export interface SkillFolder {
  dir: string;
  name: string;
  description: string | null;
  files: SkillFileInput[];
  bytes: number;
  /** Files left out because the provider cannot store them (only with skipUnsupported). */
  skipped: string[];
}

export interface PushSkillOptions {
  labels?: string[];
  commitMessage?: string;
  skipUnsupported?: boolean;
  /** Build and check the version without sending anything. */
  dryRun?: boolean;
}

export interface PullSkillOptions extends Omit<SkillSelector, 'includeContent'> {
  /** Parent folder; the skill is written to <dir>/<name>. Defaults to the current folder. */
  dir?: string;
  /** Write into a folder that already holds files. Files are overwritten, none are deleted. */
  force?: boolean;
}

interface SkillFileManifest {
  path: string;
  sha256Hash: string;
  contentLength?: number;
  content?: string | null;
}

interface SkillVersionRecord {
  name: string;
  version: number;
  labels?: string[];
  tags?: string[];
  description?: string;
  commitMessage?: string | null;
  files: SkillFileManifest[];
}

function query(params: Record<string, string | number | boolean | undefined | null>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    search.set(key, String(value));
  }
  return search.size ? `?${search.toString()}` : '';
}

function skillPath(name: string): string {
  return `/api/public/skills/${encodeURIComponent(name)}`;
}

/** A 404 with no selector means no version carries `production`; say so. */
async function withProductionHint<T>(name: string, selector: SkillSelector, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    const e = err as Error & { statusCode?: number };
    if (e.statusCode === 404 && !selector.label && selector.version === undefined) {
      e.message = `${e.message}\nWith no label or version the provider serves "production". If no version of "${name}" carries it, pass --label latest or --version <n>.`;
    }
    throw e;
  }
}

function selectorQuery(selector: SkillSelector): string {
  if (selector.label && selector.version !== undefined) {
    throw new Error('Pass a label or a version, not both: the provider refuses the two together.');
  }
  return query({ version: selector.version, label: selector.label, includeContent: selector.includeContent || undefined });
}

/** The provider's file hash: the canonical base64 SHA-256 of the file's UTF-8 bytes. */
export function skillFileHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('base64');
}

/** List skills with their latest and production versions (one page). */
export async function listSkills(filters: SkillListFilters = {}): Promise<string> {
  const client = getClient();
  const result = await client.request<unknown>('GET', `/api/public/skills${query({ ...filters })}`);
  return JSON.stringify(result, null, 2);
}

/**
 * One version of a skill and its file manifest. With neither label nor version the
 * provider serves `production`, and answers 404 when no version carries it.
 */
export async function getSkill(name: string, selector: SkillSelector = {}): Promise<string> {
  const client = getClient();
  const path = `${skillPath(name)}${selectorQuery(selector)}`;
  const result = await withProductionHint(name, selector, () => client.request<unknown>('GET', path));
  return JSON.stringify(result, null, 2);
}

/** File contents by hash, at most 50 hashes per request. */
export async function getSkillFileContents(hashes: string[]): Promise<string> {
  if (hashes.length < 1 || hashes.length > SKILL_LIMITS.hashesPerRequest) {
    throw new Error(`Ask for 1 to ${SKILL_LIMITS.hashesPerRequest} hashes at a time, not ${hashes.length}.`);
  }
  const client = getClient();
  const result = await client.request<unknown>(
    'GET',
    `/api/public/skills/files/content${query({ sha256Hashes: hashes.join(',') })}`,
  );
  return JSON.stringify(result, null, 2);
}

/** Replace a version's labels; a label moves off any other version of the skill. */
export async function setSkillLabels(name: string, version: number, labels: string[]): Promise<string> {
  if (!Number.isInteger(version) || version < 1) throw new Error(`A skill version is a positive integer, not ${version}.`);
  const client = getClient();
  const result = await client.request<unknown>(
    'PATCH',
    `${skillPath(name)}/versions/${version}`,
    { labels },
  );
  return JSON.stringify(result, null, 2);
}

/** Read name and description from the frontmatter of a SKILL.md. */
export function parseSkillFrontmatter(text: string): { name: string | null; description: string | null } {
  const match = text.replace(/^\uFEFF/, '').match(/^---\r?\n([\s\S]*?)\r?\n---\r?(?:\n|$)/);
  if (!match) return { name: null, description: null };
  const field = (key: string): string | null => {
    const line = match[1]!.match(new RegExp(`^${key}:[ \\t]*(.*)$`, 'm'));
    if (!line) return null;
    const raw = line[1]!.trim();
    return raw.replace(/^(['"])(.*)\1$/, '$2');
  };
  return { name: field('name'), description: field('description') };
}

function walk(root: string, dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || SKIPPED_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(root, full, out);
    else if (entry.isFile()) out.push(relative(root, full).split(sep).join('/'));
  }
}

/**
 * Read a skill folder into the files of one version, refusing what the provider
 * would refuse. Dotfiles, .git, node_modules and __pycache__ are never read.
 */
export function readSkillFolder(dir: string, options: { skipUnsupported?: boolean } = {}): SkillFolder {
  const root = resolve(dir);
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`${dir} is not a folder.`);
  const skillMd = join(root, 'SKILL.md');
  if (!existsSync(skillMd)) throw new Error(`${dir} has no root SKILL.md, which names the skill.`);

  const { name, description } = parseSkillFrontmatter(readFileSync(skillMd, 'utf8'));
  if (!name) throw new Error(`SKILL.md in ${dir} has no frontmatter "name:".`);
  if (name.length > SKILL_LIMITS.nameLength || !SKILL_NAME_PATTERN.test(name)) {
    throw new Error(
      `Skill name "${name}" is refused by the provider: 1 to ${SKILL_LIMITS.nameLength} lowercase letters, digits and single hyphens, no slash.`,
    );
  }
  if (!description) throw new Error(`SKILL.md in ${dir} has no frontmatter "description:".`);
  if (description.length > SKILL_LIMITS.descriptionLength && !/^[>|]/.test(description)) {
    throw new Error(`The description of "${name}" has ${description.length} characters; at most ${SKILL_LIMITS.descriptionLength}.`);
  }

  const paths: string[] = [];
  walk(root, root, paths);
  // SKILL.md first, the rest in code-point order, so a version's file list is stable.
  paths.sort((a, b) => (a === 'SKILL.md' ? -1 : b === 'SKILL.md' ? 1 : a < b ? -1 : a > b ? 1 : 0));
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const files: SkillFileInput[] = [];
  const skipped: string[] = [];
  let bytes = 0;

  for (const path of paths) {
    const supported = SKILL_FILE_EXTENSIONS.has(extname(path).toLowerCase());
    let content: string | null = null;
    const raw = readFileSync(join(root, path));
    if (supported) {
      try {
        content = decoder.decode(raw);
      } catch {
        content = null;
      }
    }
    if (content === null) {
      if (options.skipUnsupported) {
        skipped.push(path);
        continue;
      }
      throw new Error(
        `${path} cannot be stored in a skill version: only UTF-8 text files with a supported extension are. Move it out, or pass --skip-unsupported.`,
      );
    }
    if (path.length > SKILL_LIMITS.pathLength) throw new Error(`${path} is longer than ${SKILL_LIMITS.pathLength} characters.`);
    bytes += raw.length;
    files.push({ path, content });
  }

  if (files.length > SKILL_LIMITS.files) throw new Error(`${dir} holds ${files.length} files; a version holds at most ${SKILL_LIMITS.files}.`);
  if (bytes > SKILL_LIMITS.totalBytes) throw new Error(`${dir} holds ${bytes} bytes; a version holds at most ${SKILL_LIMITS.totalBytes}.`);

  return { dir: root, name, description, files, bytes, skipped };
}

async function latestVersion(name: string): Promise<SkillVersionRecord | null> {
  const client = getClient();
  try {
    return await client.request<SkillVersionRecord>('GET', `${skillPath(name)}${query({ label: 'latest' })}`);
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode === 404) return null;
    throw err;
  }
}

function sameFiles(local: SkillFileInput[], remote: SkillFileManifest[]): boolean {
  if (local.length !== remote.length) return false;
  const byPath = new Map(remote.map((f) => [f.path, f.sha256Hash]));
  return local.every((f) => byPath.get(f.path) === skillFileHash(f.content));
}

/**
 * Publish a skill folder as a new version, then give it the labels asked for.
 * When every file equals the latest version, no version is created and the
 * labels go to that version, as the provider's own CLI does.
 */
export async function pushSkill(dir: string, options: PushSkillOptions = {}): Promise<string> {
  const folder = readSkillFolder(dir, { skipUnsupported: options.skipUnsupported });
  const labels = (options.labels ?? []).filter(Boolean);
  const summary = {
    name: folder.name,
    files: folder.files.map((f) => f.path),
    bytes: folder.bytes,
    skipped: folder.skipped,
    labels,
  };

  if (options.dryRun) return JSON.stringify({ dryRun: true, ...summary }, null, 2);

  const client = getClient();
  const latest = await latestVersion(folder.name);
  let version: SkillVersionRecord;
  let created: boolean;
  if (latest && sameFiles(folder.files, latest.files ?? [])) {
    version = latest;
    created = false;
  } else {
    const body: Record<string, unknown> = { files: folder.files };
    if (options.commitMessage) body.commitMessage = options.commitMessage;
    version = await client.request<SkillVersionRecord>('POST', '/api/public/skills', body);
    created = true;
  }

  if (labels.length) {
    const kept = (version.labels ?? []).filter((l) => l !== 'latest');
    const wanted = [...new Set([...kept, ...labels])];
    version = await client.request<SkillVersionRecord>(
      'PATCH',
      `${skillPath(version.name)}/versions/${version.version}`,
      { labels: wanted },
    );
  }

  return JSON.stringify({
    ...summary,
    created,
    version: version.version,
    labels: version.labels ?? [],
  }, null, 2);
}

function safeTarget(root: string, path: string): string {
  if (!path || path.startsWith('/') || path.includes('\\') || path.split('/').some((s) => s === '..' || s === '.' || s === '')) {
    throw new Error(`The provider returned a file path that would leave the skill folder: ${JSON.stringify(path)}.`);
  }
  const target = resolve(root, ...path.split('/'));
  if (target !== root && !target.startsWith(root + sep)) {
    throw new Error(`The provider returned a file path that would leave the skill folder: ${JSON.stringify(path)}.`);
  }
  return target;
}

/** Write one version of a skill into <dir>/<name>, the folder push reads back. */
export async function pullSkill(name: string, options: PullSkillOptions = {}): Promise<string> {
  const client = getClient();
  const selector = { version: options.version, label: options.label };
  const path = `${skillPath(name)}${selectorQuery({ ...selector, includeContent: true })}`;
  const record = await withProductionHint(name, selector, () => client.request<SkillVersionRecord>('GET', path));

  const files = record.files ?? [];
  const missing = files.filter((f) => typeof f.content !== 'string').map((f) => f.sha256Hash);
  const fetched = new Map<string, string>();
  for (let i = 0; i < missing.length; i += SKILL_LIMITS.hashesPerRequest) {
    const batch = missing.slice(i, i + SKILL_LIMITS.hashesPerRequest);
    const answer = await client.request<{ data: { sha256Hash: string; content: string }[] }>(
      'GET',
      `/api/public/skills/files/content${query({ sha256Hashes: batch.join(',') })}`,
    );
    for (const item of answer.data ?? []) fetched.set(item.sha256Hash, item.content);
  }

  const root = resolve(options.dir ?? '.', record.name);
  if (existsSync(root) && readdirSync(root).length > 0 && !options.force) {
    throw new Error(`${root} already holds files. Pass --force to write over them (nothing is deleted).`);
  }

  const written: string[] = [];
  const targets = files.map((f) => ({ file: f, target: safeTarget(root, f.path) }));
  for (const { file, target } of targets) {
    const content = typeof file.content === 'string' ? file.content : fetched.get(file.sha256Hash);
    if (content === undefined) throw new Error(`The provider returned no content for ${file.path}.`);
    if (skillFileHash(content) !== file.sha256Hash) {
      throw new Error(`The content of ${file.path} does not match its hash in the manifest.`);
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, 'utf8');
    written.push(file.path);
  }

  const local: string[] = [];
  walk(root, root, local);
  const extra = local.filter((p) => !written.includes(p));

  return JSON.stringify({
    name: record.name,
    version: record.version,
    labels: record.labels ?? [],
    dir: root,
    files: written,
    ...(extra.length ? { notInVersion: extra } : {}),
  }, null, 2);
}

/** A readable table of a skills listing. */
export function formatSkillsTable(raw: string | { data?: unknown[] }): string {
  const parsed = (typeof raw === 'string' ? JSON.parse(raw) : raw) as { data?: Record<string, unknown>[] };
  const rows = parsed.data ?? [];
  if (!rows.length) return '(no skills)';
  const header = ['name', 'latest', 'production', 'tags', 'description'];
  const lines = rows.map((s) => [
    String(s.name ?? ''),
    String(s.latestVersion ?? ''),
    s.productionVersion == null ? '-' : String(s.productionVersion),
    Array.isArray(s.tags) ? s.tags.join(',') : '',
    String(s.description ?? '').replace(/\s+/g, ' ').slice(0, 70),
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...lines.map((l) => l[i]!.length)));
  const fmt = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd();
  return [fmt(header), widths.map((w) => '-'.repeat(w)).join('  '), ...lines.map(fmt)].join('\n');
}
